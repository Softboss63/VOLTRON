// Binary Expert Trader: 1-minute tiered fade, regime labels, and a
// per-user on/off switch (2026-12-19, docs/binary-trader-1m-tiered.md).
// The backtest rejected the requested regime-switching system outright —
// trend pullbacks 50.3%/49.9%, range fades 49.7%/54.1%, the combination
// 50.0%/52.1%, a loose every-minute version 592 signals a day at about
// 51% — so the regime classifier ships as a display label and the only
// signals are the tiered fade at 5-minute boundaries, where the edge
// actually lives. Signals are educational market analysis, not financial
// advice; OTC prices inside Pocket Option / Binomo can differ from
// Coinbase spot by more than a 1-minute edge, and no trade is placed
// automatically anywhere, on or off.
//
// The switch matters, so its semantics are blunt. Every account starts
// OFF, and nothing here ever turns anyone on. The engine always
// shadow-logs what it would have signalled, because forward evidence is
// the only way to learn whether spot rates survive an OTC quote, but
// Telegram goes only to accounts that turned the trader on and linked a
// chat — Tier 3 only to those who also left the Frequent tier on. A
// signal nobody was eligible to receive is stored with shadow=1 and
// labelled that way in history.
//
// Timing, because a 1-minute trade acted on a minute late isn't the trade
// that was backtested (Tier 1 falls from 57.6% to 53.9%): the scheduler
// now pings every minute. Each minute claims itself exactly once, settles
// what's due against the exact expiry candle, and refreshes the regime
// snapshot. Only the ping that lands around a 5-minute boundary may
// signal — one arriving up to 53s early waits for the boundary, one up to
// 15s late still serves it, and anything later skips that boundary
// entirely rather than signalling stale. Candles always come with an
// explicit start/end range, because Coinbase's default response runs
// minutes behind and even revises closes (probed 2026-12-19). Page polls
// only read; the deduped cycle is the only writer of signals.
import express from 'express';
import { analyzeFade, snapshotAsset, limitPerWindow, settleExact,
  FADE_1M_TIERS, FADE_1M_SETUP_IDS, PREVIOUS_5M, REGIME_EVIDENCE,
  BREAK_EVEN, ASSUMED_PAYOUT, tierView } from './binary-analysis.js';
import { fetchTrades, subminuteReadings, confirmationFor } from './binary-subminute.js';
import { fundamentals as loadFundamentals, assetFundamentals, newsStateFor, volatilityState } from './binary-fundamentals.js';
import { runForexShadow, readForexState, loadForexSettledRows, forexClock,
  FOREX_RECOVERY_AFTER_MS, FOREX_LIVE_PAIR, FOREX_SHADOW_PAIRS } from './binary-forex.js';
import { runChartShadow, readChartState, analyzeChart } from './binary-chart.js';
import { buildDailyBreakdown } from './binary-daily.js';
import { deriveAdaptationState, protectionGate, settlementDiagnostics,
  learningSummary, replayAdaptation, replayForexTechniqueSwitch,
  recordAdaptationEpisodes,
  readAdaptationLedger } from './binary-adaptation.js';
export { rsi, FADE_EXTREMES, FADE_1M_TIERS } from './binary-analysis.js';

function forexDailyBreakdown(forexRows, nowMs) {
  const daily = buildDailyBreakdown({ cryptoRows: [], forexRows: forexRows.filter(r => r.asset === FOREX_LIVE_PAIR), nowMs });
  const keep = value => Object.fromEntries(
    ['forexDelivered', 'forexShadow'].map(key => [key, value[key]]));
  return {
    ...daily,
    days: daily.days.map(day => ({ date: day.date, ...keep(day) })),
    totals: keep(daily.totals),
    reconciliation: keep(daily.reconciliation),
  };
}

export const BINARY_ASSETS = Object.freeze([
  { pair: 'BTC/USD', product: 'BTC-USD', kind: 'crypto' },
  { pair: 'ETH/USD', product: 'ETH-USD', kind: 'crypto' },
  { pair: 'SOL/USD', product: 'SOL-USD', kind: 'crypto' },
  { pair: 'XRP/USD', product: 'XRP-USD', kind: 'crypto' },
]);
export const DROPPED_ASSETS = Object.freeze([
  { pair: 'EUR/USD', reason: 'Yahoo returned degenerate candles (open = high = low = close on all 7,105 sampled), so it could never signal.' },
  { pair: 'GBP/USD', reason: 'Same degenerate Yahoo series as EUR/USD.' },
  { pair: 'AUD/USD', reason: 'Degenerate Yahoo series, and decimated to two-minute spacing.' },
  { pair: 'USD/JPY', reason: 'Only ~5 days of indicative Yahoo history; the setup is unproven there and the market closes at weekends.' },
  { pair: 'XAU/USD', reason: 'That was COMEX gold futures (GC=F), not spot, with its own hours — it once scored 85% on a Saturday from Friday\u2019s close.' },
]);
export const EXPIRY_MINUTES = 5;
// Franklin, 2026-12-31: crypto updates off; forex is the only live market.
// Historical crypto rows remain stored, but no crypto fetch, evaluation,
// storage, settlement, chart shadow, report or Telegram path runs.
export const CRYPTO_UPDATES_ENABLED = false;
export const BINARY_LIVE_MARKET = 'forex';
export const EXPIRY_MS = EXPIRY_MINUTES * 60000;
export const BOUNDARY_MS = 5 * 60000;   // signals only at 5-minute closes
export const MINUTE_MS = 60000;
// A ping up to 53s before a boundary waits for it (plus 2s for the close
// to publish, so the longest wait is 55s — comfortably inside the
// function's budget even with fetches after it). A ping up to 15s after
// the boundary still serves it. Those two windows span 68 seconds, which
// is the point: a scheduler firing every 60 seconds can't slip between
// them, whatever phase its clock happens to sit at. The 15s cutoff is
// prudence rather than measurement — 1-minute OHLC can't measure a
// ten-second delay — but a full minute late demonstrably kills the edge,
// so the line belongs close to the boundary.
export const EARLY_MS = 53000;
export const EMISSION_CUTOFF_MS = 15000;

// What this ping is for. `target` is the boundary it may signal, or null
// for the other minutes, which settle and refresh regimes only. The claim
// key is the boundary for a boundary ping (so an early ping and the next
// minute's ping can't double-run it) and the ping's own minute otherwise,
// which gives exactly one cycle per minute however often anyone calls.
export function cyclePlan(nowMs) {
  const floor = Math.floor(nowMs / BOUNDARY_MS) * BOUNDARY_MS;
  const next = floor + BOUNDARY_MS;
  if (nowMs - floor <= EMISSION_CUTOFF_MS)
    return { kind: 'boundary', target: floor, claimKey: floor, nextBoundary: next };
  if (next - nowMs <= EARLY_MS)
    return { kind: 'boundary', target: next, claimKey: next, nextBoundary: next };
  const minute = Math.floor(nowMs / MINUTE_MS) * MINUTE_MS;
  return { kind: nowMs - floor < MINUTE_MS ? 'missed-boundary' : 'mid-minute',
    target: null, claimKey: minute, nextBoundary: next,
    missedBoundary: nowMs - floor < MINUTE_MS ? floor : null };
}
export const cycleTarget = nowMs => cyclePlan(nowMs).target;

export function evaluateAsset(pair, candles, boundarySec) {
  return { pair, kind: 'crypto', ...analyzeFade(candles, boundarySec) };
}

// Explicit range, never the default response (see header). 280 minutes
// covers the 180-candle window plus settlement of anything still pending
// from the last few hours; Coinbase caps a request at 300 candles.
export async function fetchCandles(product, fetcher = fetch, nowMs = Date.now()) {
  const end = new Date(nowMs), start = new Date(nowMs - 280 * 60000);
  const res = await fetcher(
    `https://api.exchange.coinbase.com/products/${product}/candles?granularity=60`
    + `&start=${start.toISOString()}&end=${end.toISOString()}`,
    { headers: { Accept: 'application/json', 'User-Agent': 'Voltron' }, signal: AbortSignal.timeout(10000) });
  if (!res.ok) throw Object.assign(new Error(`Price feed unavailable for ${product}`), { status: 502 });
  const rows = await res.json();
  // Coinbase: [time, low, high, open, close, volume], newest first. The
  // forming candle is kept here and excluded by exact timestamps in
  // analysis/settlement, which only ever read closed candles.
  return rows.map(([time, low, high, open, close, volume]) => ({ time, open, high, low, close, volume }))
    .sort((a, b) => a.time - b.time);
}

const tablesReady = new WeakMap();
export function createBinaryTables(db) {
  // Once per pool per process. The cycle runs every minute now, and
  // re-attempting eight ALTERs each time just to watch them fail as
  // duplicates would be the busiest thing the trader does.
  if (!tablesReady.has(db)) {
    const work = createBinaryTablesOnce(db)
      .catch(error => { tablesReady.delete(db); throw error; });
    tablesReady.set(db, work);
  }
  return tablesReady.get(db);
}

async function createBinaryTablesOnce(db) {
  await db.query(`CREATE TABLE IF NOT EXISTS binary_signals (
    id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
    asset VARCHAR(16) NOT NULL, direction ENUM('CALL','PUT') NOT NULL,
    entry_price DECIMAL(24,8) NOT NULL, confidence INT NOT NULL,
    reasons JSON DEFAULT NULL, window_start DATETIME(3) NOT NULL,
    created_at DATETIME(3) NOT NULL, expires_at DATETIME(3) NOT NULL,
    exit_price DECIMAL(24,8) DEFAULT NULL,
    result ENUM('won','lost','draw') DEFAULT NULL,
    notified BOOLEAN NOT NULL DEFAULT FALSE,
    UNIQUE (asset, window_start), INDEX created (created_at)
  ) ENGINE=InnoDB`);
  // Rebuild columns, then the 1-minute ones: which setup and tier fired,
  // the regime label at the time, the calibrated probability shown, how
  // many seconds into the window the signal went out, and whether anyone
  // was eligible to receive it (shadow). Legacy rows keep setup NULL,
  // which is how every live stat excludes the old engine without deleting
  // its history, and the previous 5-minute fade keeps its own setup id.
  for (const column of [
    'setup VARCHAR(40) DEFAULT NULL',
    'calibrated_probability DECIMAL(5,4) DEFAULT NULL',
    'entry_delay_seconds INT DEFAULT NULL',
    'rsi INT DEFAULT NULL',
    'vol_ratio DECIMAL(8,3) DEFAULT NULL',
    'tier INT DEFAULT NULL',
    'regime VARCHAR(24) DEFAULT NULL',
    'regime_direction VARCHAR(10) DEFAULT NULL',
    'shadow BOOLEAN NOT NULL DEFAULT FALSE',
    'subminute JSON DEFAULT NULL',
    'confirmation VARCHAR(16) DEFAULT NULL',
    'fundamentals JSON DEFAULT NULL',
    'vol_state VARCHAR(16) DEFAULT NULL',
    'fng_value INT DEFAULT NULL',
    'fng_band VARCHAR(16) DEFAULT NULL',
    'news_intensity VARCHAR(12) DEFAULT NULL',
    'flag_fng_improving BOOLEAN DEFAULT NULL',
    'flag_vol_above15 BOOLEAN DEFAULT NULL',
    // Two-loss adaptation (2026-12-26): whether protection was active at
    // emission, why delivery was blocked if it was, and the chart
    // reading the market-reading gate judged.
    'adaptation_mode BOOLEAN NOT NULL DEFAULT FALSE',
    'adaptation_blocked VARCHAR(255) DEFAULT NULL',
    'chart_reading JSON DEFAULT NULL',
  ]) {
    try { await db.query(`ALTER TABLE binary_signals ADD COLUMN ${column}`); }
    catch (error) { if (!/duplicate|exists/i.test(error.message || '')) throw error; }
  }
  await db.query(`CREATE TABLE IF NOT EXISTS binary_automation_runs (
    id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
    source VARCHAR(24) NOT NULL, ran_at DATETIME(3) NOT NULL,
    stored_count INT NOT NULL DEFAULT 0, settled_count INT NOT NULL DEFAULT 0,
    waiting_count INT NOT NULL DEFAULT 0, effective_min_confidence INT NOT NULL,
    summary JSON DEFAULT NULL, INDEX ran (ran_at)
  ) ENGINE=InnoDB`);
  await db.query(`CREATE TABLE IF NOT EXISTS binary_cycle_claims (
    window_start DATETIME(3) NOT NULL PRIMARY KEY,
    claimed_at DATETIME(3) NOT NULL
  ) ENGINE=InnoDB`);
  // The on/off switch, one row per account. Enabled defaults FALSE in the
  // schema as well as in the read model, so no code path — a migration, a
  // stray upsert, a fresh account — can start sending anyone signals they
  // didn't ask for. The Frequent tier defaults ON, because Franklin asked
  // for frequency and the toggle shows its below-break-even rate in plain
  // sight; it only means anything once the main switch is on.
  await db.query(`CREATE TABLE IF NOT EXISTS binary_trader_settings (
    account_id CHAR(36) PRIMARY KEY,
    enabled BOOLEAN NOT NULL DEFAULT FALSE,
    frequent_tier BOOLEAN NOT NULL DEFAULT TRUE,
    updated_at DATETIME(3) NOT NULL,
    FOREIGN KEY (account_id) REFERENCES auth_users(id) ON DELETE CASCADE
  ) ENGINE=InnoDB`);
}

const decode = value => typeof value === 'string' ? JSON.parse(value) : value;

// --- Per-user settings ---------------------------------------------------
// No row means the defaults, and reading never creates one: page polls
// stay read-only, and "off" doesn't need a row to be true.
export const DEFAULT_BINARY_SETTINGS = Object.freeze({ enabled: false, frequentTier: true });

export async function binarySettings(pool, accountId) {
  if (!accountId) return { ...DEFAULT_BINARY_SETTINGS };
  await createBinaryTables(pool);
  const [rows] = await pool.execute(
    'SELECT enabled, frequent_tier FROM binary_trader_settings WHERE account_id = ? LIMIT 1',
    [accountId]);
  const row = rows?.[0];
  return row ? { enabled: Boolean(Number(row.enabled)),
      frequentTier: Boolean(Number(row.frequent_tier)) }
    : { ...DEFAULT_BINARY_SETTINGS };
}

export async function saveBinarySettings(pool, accountId, patch) {
  for (const key of ['enabled', 'frequentTier'])
    if (key in patch && typeof patch[key] !== 'boolean') {
      const error = new Error(`${key} must be true or false.`); error.status = 400; throw error;
    }
  if (!('enabled' in patch) && !('frequentTier' in patch)) {
    const error = new Error('Send enabled and/or frequentTier.'); error.status = 400; throw error;
  }
  const next = { ...await binarySettings(pool, accountId), ...patch };
  await pool.execute(
    `INSERT INTO binary_trader_settings (account_id, enabled, frequent_tier, updated_at)
     VALUES (?, ?, ?, UTC_TIMESTAMP(3))
     ON DUPLICATE KEY UPDATE enabled=VALUES(enabled),
       frequent_tier=VALUES(frequent_tier), updated_at=UTC_TIMESTAMP(3)`,
    [accountId, next.enabled ? 1 : 0, next.frequentTier ? 1 : 0]);
  return next;
}

// Who may receive a signal right now: trader on, Telegram linked, and —
// for Tier 3 — the Frequent toggle still on. This query is the whole
// safety story, so it's one place, it's joined on the account, and the
// tests drive it in every combination. A chat linked to two accounts
// gets one copy.
export async function binaryRecipients(pool, tier) {
  const [rows] = await pool.execute(
    `SELECT s.frequent_tier, a.telegram_chat_id
     FROM binary_trader_settings s
     JOIN automation_settings a ON a.account_id = s.account_id
     WHERE s.enabled = 1 AND a.telegram_chat_id IS NOT NULL
     LIMIT 100`);
  const chats = new Map();
  for (const row of Array.isArray(rows) ? rows : []) {
    if (tier === 3 && !Number(row.frequent_tier)) continue;
    chats.set(String(row.telegram_chat_id), row.telegram_chat_id);
  }
  return [...chats.values()];
}

export async function enabledBinaryUsers(pool) {
  const [rows] = await pool.execute(
    'SELECT COUNT(*) AS n FROM binary_trader_settings WHERE enabled = 1');
  return Number(rows?.[0]?.n) || 0;
}

// One-off counting reset requested by Frankin on 2026-12-18: delete that
// Lagos day's predictions and start the last-10/adaptation count afresh.
// binary_signals.created_at is written with UTC_TIMESTAMP(3) into a naive
// DATETIME, so the stored values are UTC. Africa/Lagos is UTC+1 year-round:
// 2026-12-18 in Lagos is [2026-12-17 23:00 UTC, 2026-12-18 23:00 UTC).
// The marker row makes this run exactly once; it can never delete another
// day. Earlier rows are retained in the table but excluded from history,
// performance and adaptation by the reset epoch below.
export const BINARY_DAY_RESET = Object.freeze({
  key: 'binary-reset-2026-12-18-africa-lagos',
  lagosDate: '2026-12-18',
  windowStartUtc: '2026-12-17 23:00:00.000',
  windowEndUtc: '2026-12-18 23:00:00.000',
});
const utcDbTime = date => date.toISOString().replace('T', ' ').replace('Z', '');
const resetView = row => {
  const resetAt = row.reset_at instanceof Date ? row.reset_at.toISOString()
    : String(row.reset_at).replace(' ', 'T') + (String(row.reset_at).endsWith('Z') ? '' : 'Z');
  return { lagosDate: row.lagos_date instanceof Date ? row.lagos_date.toISOString().slice(0, 10) : String(row.lagos_date).slice(0, 10), windowStartUtc: BINARY_DAY_RESET.windowStartUtc,
    windowEndUtc: BINARY_DAY_RESET.windowEndUtc,
    deletedCount: Number(row.deleted_count) || 0,
    remainingTodayCount: Number(row.remaining_today_count) || 0,
    resetAt, resetAtDb: utcDbTime(new Date(resetAt)) };
};

export async function ensureBinaryDayReset(db, { now = Date.now } = {}) {
  await createBinaryTables(db);
  await db.query(`CREATE TABLE IF NOT EXISTS binary_signal_resets (
    reset_key VARCHAR(80) NOT NULL PRIMARY KEY,
    lagos_date DATE NOT NULL,
    window_start_utc DATETIME(3) NOT NULL,
    window_end_utc DATETIME(3) NOT NULL,
    deleted_count INT NOT NULL DEFAULT 0,
    remaining_today_count INT NOT NULL DEFAULT 0,
    reset_at DATETIME(3) NOT NULL
  ) ENGINE=InnoDB`);
  const run = async conn => {
    const [existing] = await conn.execute(
      'SELECT lagos_date, deleted_count, remaining_today_count, reset_at FROM binary_signal_resets WHERE reset_key = ?',
      [BINARY_DAY_RESET.key]);
    if (existing?.[0]) return resetView(existing[0]);
    const resetAtDb = utcDbTime(new Date(now()));
    const [claim] = await conn.execute(
      `INSERT IGNORE INTO binary_signal_resets
       (reset_key, lagos_date, window_start_utc, window_end_utc, deleted_count, remaining_today_count, reset_at)
       VALUES (?, ?, ?, ?, 0, 0, ?)`,
      [BINARY_DAY_RESET.key, BINARY_DAY_RESET.lagosDate,
       BINARY_DAY_RESET.windowStartUtc, BINARY_DAY_RESET.windowEndUtc, resetAtDb]);
    if (!claim.affectedRows) {
      const [row] = await conn.execute(
        'SELECT lagos_date, deleted_count, remaining_today_count, reset_at FROM binary_signal_resets WHERE reset_key = ?',
        [BINARY_DAY_RESET.key]);
      return resetView(row[0]);
    }
    const window = [BINARY_DAY_RESET.windowStartUtc, BINARY_DAY_RESET.windowEndUtc];
    const [before] = await conn.execute(
      'SELECT COUNT(*) AS n FROM binary_signals WHERE created_at >= ? AND created_at < ?', window);
    const [deleted] = await conn.execute(
      'DELETE FROM binary_signals WHERE created_at >= ? AND created_at < ?', window);
    const [after] = await conn.execute(
      'SELECT COUNT(*) AS n FROM binary_signals WHERE created_at >= ? AND created_at < ?', window);
    const deletedCount = Number(deleted.affectedRows ?? before?.[0]?.n) || 0;
    const remainingTodayCount = Number(after?.[0]?.n) || 0;
    await conn.execute(
      'UPDATE binary_signal_resets SET deleted_count = ?, remaining_today_count = ? WHERE reset_key = ?',
      [deletedCount, remainingTodayCount, BINARY_DAY_RESET.key]);
    return resetView({ lagos_date: BINARY_DAY_RESET.lagosDate,
      deleted_count: deletedCount, remaining_today_count: remainingTodayCount,
      reset_at: resetAtDb });
  };
  if (!db.getConnection) return run(db);
  const conn = await db.getConnection();
  try {
    await conn.beginTransaction();
    const result = await run(conn);
    await conn.commit();
    return result;
  } catch (error) {
    await conn.rollback().catch(() => {});
    throw error;
  } finally { conn.release(); }
}

// Performance over the most recent settled trades (newest first input).
// Units assume a typical 80% binary payout and a flat 1-unit stake, purely
// to score the signals; actual Pocket Option / Binomo payouts vary.
export function performance(settled, count = 10) {
  const last = settled.slice(0, count);
  const won = last.filter(t => t.result === 'won').length;
  const lost = last.filter(t => t.result === 'lost').length;
  const draws = last.filter(t => t.result === 'draw').length;
  let streak = 0;
  for (const t of last) {
    if (!streak) { if (t.result === 'draw') continue; streak = t.result === 'won' ? 1 : -1; }
    else if ((streak > 0) === (t.result === 'won') && t.result !== 'draw') streak += Math.sign(streak);
    else break;
  }
  const split = key => Object.fromEntries([...new Set(last.map(t => t[key]))].map(value => {
    const rows = last.filter(t => t[key] === value);
    return [value, { trades: rows.length, won: rows.filter(t => t.result === 'won').length,
      lost: rows.filter(t => t.result === 'lost').length }];
  }));
  const winRate = won + lost ? Math.round(won / (won + lost) * 100) : null;
  return {
    trades: last.length, won, lost, draws, winRate, streak,
    sequence: last.map(t => t.result === 'won' ? 'W' : t.result === 'lost' ? 'L' : 'D').reverse(),
    entries: last.map(t => { const tier = FADE_1M_TIERS.find(x => x.id === t.setup) || null;
      return { result: t.result === 'won' ? 'W' : t.result === 'lost' ? 'L' : 'D', asset: t.asset, direction: t.direction,
        tier: tier?.tier ?? null, tierName: tier?.name ?? null, indicator: tier?.indicator ?? null,
        confidencePercent: tier?.measured.winRate ?? null }; }).reverse(),
    units: Number((won * 0.8 - lost).toFixed(2)),
    grade: winRate == null ? 'No settled trades yet'
      : winRate >= 56 ? 'At or above break-even (55.6% at 80% payout)' : 'Below break-even (55.6% at 80% payout)',
    byDirection: split('direction'), byAsset: split('asset'),
  };
}


export async function latestBinaryAutomation(db) {
  await createBinaryTables(db);
  const [rows] = await db.execute(
    `SELECT source, ran_at, stored_count, settled_count, waiting_count,
            summary FROM binary_automation_runs
     WHERE source IN ('sync', 'trigger') ORDER BY ran_at DESC LIMIT 1`);
  const row = rows?.[0];
  if (!row) return null;
  const ranAt = row.ran_at instanceof Date ? row.ran_at.toISOString()
    : String(row.ran_at).replace(' ', 'T') + (String(row.ran_at).endsWith('Z') ? '' : 'Z');
  return { source: row.source, ranAt, storedCount: Number(row.stored_count) || 0,
    settledCount: Number(row.settled_count) || 0,
    waitingCount: Number(row.waiting_count) || 0,
    summary: decode(row.summary) };
}

export const FUNDAMENTALS_NOTE = 'Backtested over all 7,226 signals in 120 days: Fear & Greed level is flat (extreme fear 55.7% vs greed 55.9%), volatility buckets flip sign between periods, and every gate that helped holdout failed in train while cutting a third to nine-tenths of the feed. So fundamentals are context plus a shadow A/B, not a gate. Two pre-registered flags are logged for fresh data — Fear & Greed up 10+ in 7 days, and volRatio above 1.5 in Tiers 1–2 — and news has no honest free historical backtest, so its record starts now.';
const sleepReal = ms => new Promise(resolve => setTimeout(resolve, ms));

const watTime = ms => new Intl.DateTimeFormat('en-GB',
  { timeZone: 'Africa/Lagos', hour: '2-digit', minute: '2-digit', second: '2-digit',
    hour12: false }).format(new Date(ms)) + ' WAT';

// Two-loss adaptation state, derived from settled DELIVERED rows so it
// survives restarts and every reader derives the same episodes.
export async function loadAdaptationState(pool, nowMs = Date.now()) {
  const delivered = [];
  const candidates = [];
  try {
    const [fxRows] = await pool.execute(
      `SELECT id, asset, direction, result, setup, rsi, vol_ratio,
              window_start, expires_at, entry_price, exit_price,
              delivered, rollover,
              delivery_age_seconds AS entry_delay_seconds
       FROM binary_forex_signals
       WHERE result IS NOT NULL AND rollover = 0
       ORDER BY expires_at ASC, window_start ASC, asset ASC, id ASC`);
    for (const row of Array.isArray(fxRows) ? fxRows : []) {
      const mapped = { ...row, id: `fx-${row.id}`, market: 'forex',
        tier: row.setup === 'forex-fade-1m-t2' ? 2
          : row.setup === 'forex-fade-1m-t3' ? 3 : 1 };
      candidates.push(mapped);
      if (Number(row.delivered) && row.asset === FOREX_LIVE_PAIR) delivered.push(mapped);
    }
  } catch { /* forex tables arrive with the first forex cycle */ }
  const forex = deriveAdaptationState(delivered, nowMs);
  return { state: forex, states: { forex }, delivered, candidates };
}

// The adaptation state every reader sees must be the same combined
// crypto+forex delivered record the cycle gates on. Deriving it from
// crypto rows alone hid forex-triggered episodes from stats and the
// trader page (2026-12-29: two delivered GBP/USD losses, episodeCount
// unmoved). Fall back to the crypto-only derivation only if the
// combined load itself fails.
const adaptationView = (state, ledger = []) => ({
  mode: state.mode,
  consecutiveDeliveredLosses: state.consecutiveDeliveredLosses,
  triggerLossesNeeded: state.triggerLossesNeeded,
  activeEpisode: state.activeEpisode,
  episodeCount: state.episodeCount,
  cooldownCombos: state.cooldownCombos,
  exitCondition: state.exitCondition,
  rule: state.rule,
  honestLimit: state.honestLimit,
  ledger,
});

async function combinedAdaptationView(pool, now) {
  let state, states = null, delivered = [], candidates = [];
  try {
    ({ state, states, delivered, candidates } =
      await loadAdaptationState(pool, now()));
  } catch { state = deriveAdaptationState([], now()); }
  const tallyOf = rows => {
    const won = rows.filter(r => r.result === 'won').length;
    const lost = rows.filter(r => r.result === 'lost').length;
    const draws = rows.filter(r => r.result === 'draw').length;
    return { won, lost, draws, sample: won + lost,
      winRate: won + lost ? Number((won / (won + lost) * 100).toFixed(1)) : null,
      units: Number((won * 0.8 - lost).toFixed(1)) };
  };
  return {
    ...adaptationView(state,
      await readAdaptationLedger(pool).catch(() => [])),
    liveMarket: BINARY_LIVE_MARKET, livePair: FOREX_LIVE_PAIR, shadowPairs: [...FOREX_SHADOW_PAIRS],
    cryptoUpdatesEnabled: CRYPTO_UPDATES_ENABLED,
    markets: states ? { forex: adaptationView(states.forex) } : null,
    forexDelivered: tallyOf(delivered),
    learning: learningSummary(candidates),
    learningScope: 'GBP/USD live; EUR/GBP and USD/JPY shadow only',
    livePair: FOREX_LIVE_PAIR, shadowPairs: [...FOREX_SHADOW_PAIRS],
    replay: replayAdaptation(delivered),
    techniqueSwitchShadow: replayForexTechniqueSwitch(candidates),
    replayNote: 'GBP/USD only for live delivery, protection and headline reporting since 2026-12-31. EUR/GBP and USD/JPY remain shadow and cannot affect GBP/USD. Crypto history is preserved but crypto state cannot affect forex delivery or reports.',
  };
}

// One minute's cycle. Settlement and the regime snapshot happen every
// minute; signals only happen at a boundary the ping reached in time, and
// Telegram only happens for accounts that turned the trader on. The
// last-10 record stays display only — ten trades can't tell an edge from
// noise, so it doesn't steer anything.
export async function runBinaryCycle(pool, { telegram = null, fetcher = fetch,
  now = Date.now, sleep = sleepReal, source = 'sync', plan, forexApiKey,
  background = null } = {}) {
  await ensureBinaryDayReset(pool, { now });
  plan ||= cyclePlan(now());
  const { target } = plan;
  if (target != null && now() < target + 2000)
    await sleep(target + 2000 - now()); // just past the close

  let settledCount = 0;

  // Two-loss adaptation (core instruction, 2026-12-26): state is
  // derived from the settled delivered record after settlement, so a
  // second consecutive delivered loss puts THIS boundary into
  // protection. Trigger settlements are re-verified against the exact
  // expiry candle and the episode is written to the learning ledger;
  // a ledger failure surfaces in the summary, never silently.
  let adaptation = null, adaptationError = null, adaptationStates = null;
  try {
    const loaded = await loadAdaptationState(pool, now());
    adaptationStates = loaded.states;
    // Crypto gate judges the crypto chain only. Forex judges its own.
    adaptation = loaded.states.forex;
    const diagnosticsByKey = {};
    const allEpisodes = [...loaded.states.forex.episodes];
    for (const episode of allEpisodes.slice(-6)) {
      const triggerRows = loaded.delivered.filter(r =>
        episode.triggerSignalIds.includes(r.id));
      if (triggerRows.length)
        diagnosticsByKey[episode.triggerKey] = settlementDiagnostics(
          triggerRows, row => row.exit_price == null ? null
            : { result: row.result, exit: Number(row.exit_price) });
    }
    await recordAdaptationEpisodes(pool,
      { ...adaptation, episodes: allEpisodes.slice(-6) },
      diagnosticsByKey);
    adaptation = { ...adaptation,
      diagnostics: adaptation.activeEpisode
        ? diagnosticsByKey[adaptation.activeEpisode.triggerKey] ?? null : null };
  } catch (error) {
    adaptationError = error.code || error.message || 'internal';
    console.warn('Two-loss adaptation check failed:', adaptationError);
  }

  const enabledUsers = await enabledBinaryUsers(pool).catch(() => 0);
  const nextBoundary = plan.nextBoundary ?? (target == null ? null : target + BOUNDARY_MS);
  const assets = [];
  const recipientsByTier = new Map();
  const recipients = async tier => {
    if (!recipientsByTier.has(tier))
      recipientsByTier.set(tier, await binaryRecipients(pool, tier).catch(() => []));
    return recipientsByTier.get(tier);
  };
  const stored = [];
  const telegramRetries = [];
  const chart = null;
  const lastBoundary = Math.floor(now() / BOUNDARY_MS) * BOUNDARY_MS;
  const recoveryTarget = target == null && plan.missedBoundary == null
    && now() - lastBoundary > FOREX_RECOVERY_AFTER_MS
    && forexClock(lastBoundary).open ? lastBoundary : null;
  const forexTarget = target ?? plan.missedBoundary ?? recoveryTarget;
  // Forex must never hold the cycle response open. An early ping arrives
  // up to 53s before the boundary and waits for it; forex then sleeps
  // until boundary+50s (retry +80s) for Twelve Data to publish. Awaited
  // inline, that made every pre-boundary ping a 100s+ hang and the
  // scheduler timed out at 90s with zero bytes (03:39, 03:44, 03:49 WAT
  // on 2026-12-22, three for three). On serverless the forex check runs
  // as background work (waitUntil) after the response; crypto has
  // already stored and sent everything it owes by then, and the forex
  // verdict lands in its own tables when the poll completes. Without a
  // background runner (local/tests) it is awaited as before.
  let forex = null;
  if (forexTarget != null) {
    const forexWork = runForexShadow(pool,
      { fetcher, now, sleep, target: forexTarget, apiKey: forexApiKey,
        protection: adaptationStates ? {
          mode: adaptationStates.forex.mode,
          cooldownCombos: adaptationStates.forex.cooldownCombos,
          // Per market cap. Crypto deliveries never consume the
          // forex protection slot.
          alreadyDeliveredThisBoundary: 0 } : null,
        // Forex settles inside its own run, after the snapshot above:
        // re-derive protection there so a second delivered loss
        // settling in that run gates the same boundary's delivery.
        refreshProtection: async () => {
          const { states } = await loadAdaptationState(pool, now());
          return { mode: states.forex.mode,
            cooldownCombos: states.forex.cooldownCombos };
        },
        // Behind Franklin's existing switch only: binaryRecipients is
        // the same gate crypto uses (enabled + linked chat + Frequent
        // toggle for Tier 3). Off means zero chats and shadow logging.
        deliver: async signal => {
          const chats = await recipients(signal.tier);
          if (!chats.length) return { sent: 0, attempted: 0 };
          if (!telegram) return { sent: 0, attempted: chats.length,
            note: 'Telegram bot is not configured in this environment' };
          const { formatForexSignalMessage } = await import('./telegram.js');
          let sent = 0;
          for (const chatId of chats) {
            try {
              await telegram.send(chatId, formatForexSignalMessage(signal));
              sent++;
            } catch (error) {
              console.warn('Forex Telegram drop failed:',
                error.code || 'internal');
            }
          }
          return { sent, attempted: chats.length };
        } })
      .catch(error => {
        console.warn('Forex shadow check failed:', error.code || error.message || 'internal');
        return null;
      });
    if (background) {
      background(forexWork);
      forex = { state: 'deferred', boundaryAt: new Date(forexTarget).toISOString(),
        stored: [], settledCount: 0,
        note: 'Forex checks this boundary in the background once the feed publishes its candle; the verdict lands on the trader page without holding the cycle response open.' };
    } else {
      forex = await forexWork;
    }
  }

  const waiting = assets.filter(a => !a.signal)
    .map(a => ({ pair: a.pair, reason: a.reason || 'NO TRADE — waiting.' }));
  const summary = { kind: plan.kind, minuteAt: new Date(plan.claimKey).toISOString(),
    adaptation: adaptation ? { ...adaptationView(adaptation),
      markets: adaptationStates ? {
        forex: adaptationView(adaptationStates.forex) } : null } : null,
    adaptationError,
    stored, settledCount, waiting, telegramRetries, enabledUsers,
    expiryMinutes: EXPIRY_MINUTES,
    boundaryAt: target == null ? null : new Date(target).toISOString(),
    nextBoundaryAt: new Date(nextBoundary).toISOString(),
    regimes: assets.map(a => ({ pair: a.pair, price: a.price ?? null,
      rsi: a.rsi ?? null, volRatio: a.volRatio ?? null,
      regime: a.regime ?? null, candleCloseAt: a.candleCloseAt ?? null,
      subminute: a.subminute ?? null })),
    liveMarket: BINARY_LIVE_MARKET, livePair: FOREX_LIVE_PAIR, shadowPairs: [...FOREX_SHADOW_PAIRS], cryptoUpdatesEnabled: CRYPTO_UPDATES_ENABLED,
    setups: ['forex-multitechnique-shadow'], assets, forex, chart };
  try {
    await pool.execute(
      `INSERT INTO binary_automation_runs
       (source, ran_at, stored_count, settled_count, waiting_count,
        effective_min_confidence, summary)
       VALUES (?, UTC_TIMESTAMP(3), ?, ?, ?, ?, ?)`,
      [source, stored.length, settledCount, waiting.length,
       Math.round(FADE_1M_TIERS[0].calibratedProbability * 100), JSON.stringify(summary)]);
    // A run a minute adds up; the hourly cycle tidies claims and run
    // summaries older than two weeks. Signals are never pruned.
    if (plan.claimKey % 3600000 === 0) {
      await pool.execute(
        'DELETE FROM binary_automation_runs WHERE ran_at < UTC_TIMESTAMP(3) - INTERVAL 14 DAY');
      await pool.execute(
        'DELETE FROM binary_cycle_claims WHERE claimed_at < UTC_TIMESTAMP(3) - INTERVAL 14 DAY');
    }
  } catch (error) {
    console.warn('Binary automation run record failed:', error.code || 'internal');
  }
  return { generatedAt: new Date(now()).toISOString(), automation: { source, ...summary },
    adaptation: summary.adaptation, adaptationError,
    assets, stored, settledCount, waiting, boundaryAt: summary.boundaryAt,
    nextBoundaryAt: summary.nextBoundaryAt, enabledUsers, regimes: summary.regimes, forex, chart };
}

// One tally shape for the page and the public stats, so the two can't drift.
export function tallyRows(rows) {
  const won = rows.filter(r => r.result === 'won').length;
  const lost = rows.filter(r => r.result === 'lost').length;
  const draws = rows.filter(r => r.result === 'draw').length;
  const winRate = won + lost ? Number((won / (won + lost) * 100).toFixed(1)) : null;
  return { won, lost, draws, n: won + lost, winRate,
    aboveBreakEven: winRate == null ? null : winRate > BREAK_EVEN * 100,
    units: Number((won * ASSUMED_PAYOUT - lost).toFixed(2)) };
}

// Aggregate live record, no account data: anyone can check whether the
// trader's numbers match its claims without a login. Shadow signals are
// in the headline tallies (that's the engine's record); `delivered` is
// the subset that actually went to Telegram while a switch was on.
export async function binaryPublicStats(pool, { now = Date.now, forexApiKey } = {}) {
  await createBinaryTables(pool);
  const [settledRows] = await pool.execute(
    `SELECT id, asset, direction, result, setup, tier, regime, rsi, vol_ratio,
            window_start, entry_price, exit_price, entry_delay_seconds,
            shadow, confirmation, expires_at, vol_state, fng_band,
            news_intensity, flag_fng_improving, flag_vol_above15
     FROM binary_signals WHERE setup IS NOT NULL AND result IS NOT NULL
     ORDER BY expires_at DESC`);
  const [pendingRows] = await pool.execute(
    `SELECT setup FROM binary_signals WHERE result IS NULL AND setup IS NOT NULL`);
  const all = Array.isArray(settledRows) ? settledRows : [];
  const settled = all.filter(r => FADE_1M_SETUP_IDS.includes(r.setup));
  const previous = all.filter(r => r.setup === PREVIOUS_5M.id);
  const delivered = settled.filter(r => !Number(r.shadow));
  const pending = (Array.isArray(pendingRows) ? pendingRows : [])
    .filter(r => FADE_1M_SETUP_IDS.includes(r.setup)).length;
  const byConfirmation = rows => Object.fromEntries(
    ['confirmed', 'partial', 'unconfirmed', 'no-data']
      .map(state => [state, tallyRows(rows.filter(r => (r.confirmation || 'no-data') === state))]));
  const tiers = FADE_1M_TIERS.map(t => ({ tier: t.tier, id: t.id, name: t.name,
    indicator: t.indicator, confidencePercent: t.measured.winRate,
    backtest: t.measured,
    live: tallyRows(settled.filter(r => r.setup === t.id)),
    delivered: tallyRows(delivered.filter(r => r.setup === t.id)) }));
  const iso = v => v == null ? null : new Date(v).toISOString();
  const forex = await readForexState(pool, { now, apiKey: forexApiKey });
  const forexRows = await loadForexSettledRows(pool).catch(() => []);
  return {
    generatedAt: new Date(now()).toISOString(),
    expiryMinutes: EXPIRY_MINUTES,
    breakEven: Number((BREAK_EVEN * 100).toFixed(1)),
    assumedPayout: ASSUMED_PAYOUT,
    since: settled.length ? iso(settled.at(-1).expires_at) : null,
    latestSettledAt: settled.length ? iso(settled[0].expires_at) : null,
    pending,
    overall: tallyRows(settled),
    delivered: tallyRows(delivered),
    shadow: tallyRows(settled.filter(r => Number(r.shadow))),
    tiers,
    byTier: Object.fromEntries(tiers.map(t => [t.id, t.live])),
    byConfirmation: byConfirmation(settled),
    fundamentals: {
      byVolState: Object.fromEntries(['calm','elevated','event-driven','unknown'].map(k => [k, tallyRows(settled.filter(r => (r.vol_state || 'unknown') === k))])),
      byFearGreed: Object.fromEntries(['extreme-fear','fear','neutral','greed','extreme-greed','unknown'].map(k => [k, tallyRows(settled.filter(r => (r.fng_band || 'unknown') === k))])),
      byNewsIntensity: Object.fromEntries(['quiet','normal','busy','event','unknown'].map(k => [k, tallyRows(settled.filter(r => (r.news_intensity || 'unknown') === k))])),
      shadowFlags: { fngImproving10: tallyRows(settled.filter(r => Number(r.flag_fng_improving) === 1)),
        fngNotImproving: tallyRows(settled.filter(r => r.flag_fng_improving != null && Number(r.flag_fng_improving) === 0)),
        volAbove15Tiers12: tallyRows(settled.filter(r => Number(r.flag_vol_above15) === 1 && r.setup !== 'fade-1m-t3')),
        volAtOrBelow15Tiers12: tallyRows(settled.filter(r => r.flag_vol_above15 != null && Number(r.flag_vol_above15) === 0 && r.setup !== 'fade-1m-t3')) },
      note: FUNDAMENTALS_NOTE },
    last10: performance(settled, 10),
    adaptation: await combinedAdaptationView(pool, now),
    previous5m: tallyRows(previous),
    forex,
    daily: forexDailyBreakdown(forexRows, now()),
    chart: null,
    liveMarket: BINARY_LIVE_MARKET, livePair: FOREX_LIVE_PAIR, shadowPairs: [...FOREX_SHADOW_PAIRS], cryptoUpdatesEnabled: CRYPTO_UPDATES_ENABLED,
    note: 'GBP/USD only for live forex delivery and headline reporting since 2026-12-31. EUR/GBP is a shadow specialist and USD/JPY is shadow only. Crypto history is preserved in storage but is not a live update, report segment or delivery input. Forex reading uses 1 minute candles and 5 minute expiry. Units assume flat 1 unit stakes at 80 percent payout, so break even is 55.6 percent. Broker quote and payout by expiry remain unverified.',
  };
}

// The page's read model. Reads only — no fetches, no signal writes, no
// settlement, and no settings row created for someone who never touched
// the switch. The deduped minute cycle writes; the page shows its work.
export async function readBinaryState(pool, { now = Date.now, accountId = null, forexApiKey } = {}) {
  await createBinaryTables(pool);
  const settings = await binarySettings(pool, accountId);
  const latest = await latestBinaryAutomation(pool).catch(() => null);
  const [history] = await pool.execute(
    `SELECT asset, direction, entry_price, exit_price, confidence, reasons,
            window_start, created_at, expires_at, result, setup,
            calibrated_probability, entry_delay_seconds, rsi, vol_ratio,
            tier, regime, regime_direction, shadow, subminute, confirmation, fundamentals, vol_state, fng_value, fng_band, news_intensity
     FROM binary_signals WHERE setup IS NOT NULL
     ORDER BY window_start DESC LIMIT 30`);
  const [settledRows] = await pool.execute(
    `SELECT id, asset, direction, result, setup, tier, regime, rsi, vol_ratio,
            window_start, expires_at, entry_price, exit_price,
            entry_delay_seconds, shadow, confirmation, vol_state, fng_band,
            news_intensity FROM binary_signals
     WHERE setup IS NOT NULL AND result IS NOT NULL ORDER BY expires_at DESC`);
  const all = Array.isArray(settledRows) ? settledRows : [];
  // Live stats judge the 1-minute tiers only. The previous 5-minute fade
  // keeps a separate tally, because blending a 59% 5-minute rule into a
  // 1-minute record would flatter exactly the number Franklin needs raw.
  const settled = all.filter(r => FADE_1M_SETUP_IDS.includes(r.setup));
  const previous = all.filter(r => r.setup === PREVIOUS_5M.id);
  const group = key => Object.fromEntries(
    [...new Set(settled.map(r => r[key]))].map(v => [v, tallyRows(settled.filter(r => r[key] === v))]));
  const tiers = FADE_1M_TIERS.map(t => ({ ...tierView(t),
    live: tallyRows(settled.filter(r => r.setup === t.id)) }));
  const nextBoundary = Math.ceil((now() + 1) / BOUNDARY_MS) * BOUNDARY_MS;
  const tierOf = setup => FADE_1M_TIERS.find(t => t.id === setup) || null;
  const forex = await readForexState(pool, { now, apiKey: forexApiKey });
  const forexRows = await loadForexSettledRows(pool).catch(() => []);
  return {
    generatedAt: new Date(now()).toISOString(),
    expiryMinutes: EXPIRY_MINUTES,
    boundaryMinutes: BOUNDARY_MS / 60000,
    cycleSeconds: 60,
    emissionCutoffSeconds: EMISSION_CUTOFF_MS / 1000,
    breakEven: Number((BREAK_EVEN * 100).toFixed(1)),
    assumedPayout: ASSUMED_PAYOUT,
    settings,
    tiers,
    droppedAssets: DROPPED_ASSETS,
    nextBoundaryAt: new Date(nextBoundary).toISOString(),
    lastCycle: latest && { source: latest.source, ranAt: latest.ranAt,
      kind: latest.summary?.kind ?? null,
      minuteAt: latest.summary?.minuteAt ?? null,
      boundaryAt: latest.summary?.boundaryAt ?? null,
      enabledUsers: latest.summary?.enabledUsers ?? null,
      storedCount: latest.storedCount, settledCount: latest.settledCount },
    assets: [],
    fundamentals: latest?.summary?.fundamentals || null,
    fundamentalsNote: FUNDAMENTALS_NOTE,
    forex,
    daily: forexDailyBreakdown(forexRows, now()),
    chart: null,
    liveMarket: BINARY_LIVE_MARKET, livePair: FOREX_LIVE_PAIR, shadowPairs: [...FOREX_SHADOW_PAIRS], cryptoUpdatesEnabled: CRYPTO_UPDATES_ENABLED,
    platforms: ['Pocket Option', 'Binomo'],
    history: (Array.isArray(history) ? history : []).map(h => {
      const tier = tierOf(h.setup);
      return { ...h, reasons: decode(h.reasons), subminute: decode(h.subminute), fundamentals: decode(h.fundamentals), shadow: Boolean(Number(h.shadow)),
        tier: tier?.tier ?? null, tierName: tier?.name ?? null, indicator: tier?.indicator ?? null, confidencePercent: tier?.measured.winRate ?? null,
        previous5m: h.setup === PREVIOUS_5M.id,
        setupLabel: tier ? `Tier ${tier.tier} ${tier.name} · 1-minute`
          : h.setup === PREVIOUS_5M.id ? 'Previous 5-minute fade (excluded from live stats)'
          : h.setup };
    }),
    last10: performance(settled, 10),
    adaptation: await combinedAdaptationView(pool, now),
    live: { overall: tallyRows(settled), byAsset: group('asset'),
      byDirection: group('direction'),
      byConfirmation: Object.fromEntries(['confirmed','partial','unconfirmed','no-data']
        .map(state => [state, tallyRows(settled.filter(r => (r.confirmation || 'no-data') === state))])),
      byVolState: Object.fromEntries(['calm','elevated','event-driven','unknown'].map(k => [k, tallyRows(settled.filter(r => (r.vol_state || 'unknown') === k))])),
      byFearGreed: Object.fromEntries(['extreme-fear','fear','neutral','greed','extreme-greed','unknown'].map(k => [k, tallyRows(settled.filter(r => (r.fng_band || 'unknown') === k))])),
      byNewsIntensity: Object.fromEntries(['quiet','normal','busy','event','unknown'].map(k => [k, tallyRows(settled.filter(r => (r.news_intensity || 'unknown') === k))])),
      confirmationNote: 'Shadow A/B for 15s/30s confirmation: every signal logs whether the real sub-minute candles into the boundary already moved in its direction (confirmed = both, partial = one, unconfirmed = neither). The state never gates a signal until a few hundred settled trades per state say it should.',
      byTier: Object.fromEntries(tiers.map(t => [t.id, t.live])),
      previous5m: tallyRows(previous),
      note: 'Live record of the 1-minute tiers only, shadow signals included, settled against the exact Coinbase candle that closes 60 seconds after entry. Judge a tier after a few hundred trades, not ten — at a true 57%, the last 10 will often look broken or brilliant by chance alone. This measures spot; your platform\'s OTC quote is a different price.' },
    honesty: { ...REGIME_EVIDENCE,
      target8020: 'An 80% win rate was not reachable at any useful frequency, at 1 minute or 5. The strictest filter combination in 120 days of data hit 80.0% on 15 trades, which is noise. Tier 1 at 57.6% (95% interval 55.1–60.1%, which includes break-even) is the strongest honest number here, and it finished +78 units flat-staked over 120 days with a 35-unit drawdown and a 12-trade losing streak along the way.',
      frequency: 'Signals cluster in volatile stretches, so the daily averages don\'t arrive evenly: Tiers 1+2 produced at least one signal in only 38% of hours, Tiers 1–3 in 53%. Quiet evenings with nothing, then bursts of correlated assets at once, is the system working as measured. Genuinely frequent signals at a profitable rate don\'t exist on these assets; the tiers let you choose per signal instead of the engine choosing for you.',
    },
    disclaimer: 'Educational signals from Coinbase spot prices, not financial advice. Pocket Option and Binomo OTC prices can differ by more than a 1-minute edge, binary trades can lose the full stake, and no trade is placed for you whether the trader is on or off.',
  };
}

// Public trigger, one real cycle per minute. The claim key comes from the
// plan, so a ping 50s before a boundary, the boundary minute's own ping,
// and anyone else calling the endpoint are all the same cycle.
export async function runThrottledBinaryCycle(pool, { telegram = null,
  fetcher = fetch, now = Date.now, sleep = sleepReal, background = null } = {}) {
  await createBinaryTables(pool);
  const plan = cyclePlan(now());
  const claimKey = new Date(plan.claimKey);
  const [claim] = await pool.execute(
    `INSERT IGNORE INTO binary_cycle_claims (window_start, claimed_at)
     VALUES (?, UTC_TIMESTAMP(3))`, [claimKey]);
  const shape = (ran, summary, note) => ({ ran, deduped: !ran,
    kind: summary?.kind ?? plan.kind,
    minuteAt: claimKey.toISOString(),
    boundaryAt: summary ? summary.boundaryAt
      : plan.target == null ? null : new Date(plan.target).toISOString(),
    nextBoundaryAt: summary?.nextBoundaryAt
      || new Date(Math.ceil((now() + 1) / BOUNDARY_MS) * BOUNDARY_MS).toISOString(),
    expiryMinutes: EXPIRY_MINUTES, cycleSeconds: 60,
    setups: ['forex-multitechnique-shadow'], liveMarket: BINARY_LIVE_MARKET, livePair: FOREX_LIVE_PAIR, shadowPairs: [...FOREX_SHADOW_PAIRS], cryptoUpdatesEnabled: CRYPTO_UPDATES_ENABLED,
    enabledUsers: summary?.enabledUsers ?? null,
    regimes: summary?.regimes || [],
    stored: summary?.stored || [], settledCount: summary?.settledCount || 0,
    waiting: summary?.waiting || [],
    telegramRetries: summary?.telegramRetries || [],
    adaptation: summary?.adaptation ?? null,
    adaptationError: summary?.adaptationError ?? null,
    forex: summary?.forex ? { state: summary.forex.state, stored: summary.forex.stored || [], settledCount: summary.forex.settledCount || 0 } : null,
    chart: summary?.chart ? { state: summary.chart.state, boundaryAt: summary.chart.boundaryAt, stored: summary.chart.stored || [], settledCount: summary.chart.settledCount || 0 } : null,
    fundamentals: summary?.fundamentals || null,
    ...(note ? { note } : {}) });
  if (!claim.affectedRows) {
    const latest = await latestBinaryAutomation(pool).catch(() => null);
    const fresh = latest?.summary?.minuteAt === claimKey.toISOString();
    return shape(false, fresh ? latest.summary : null, fresh
      ? 'A cycle already ran for this minute; returning its summary.'
      : 'A cycle is already running for this minute.');
  }
  try {
    const result = await runBinaryCycle(pool,
      { telegram, fetcher, now, sleep, source: 'trigger', plan, background });
    return { ...shape(true, result.automation), generatedAt: result.generatedAt };
  } catch (error) {
    await pool.execute('DELETE FROM binary_cycle_claims WHERE window_start = ?',
      [claimKey]).catch(() => {});
    throw error;
  }
}

export function binaryCycleRouter({ pool, telegram = null, fetcher = fetch, now = Date.now, sleep, background = null }) {
  const router = express.Router();
  const handler = (req, res, next) => runThrottledBinaryCycle(pool,
    { telegram, fetcher, now, background, ...(sleep ? { sleep } : {}) })
    .then(summary => { res.set('Cache-Control', 'no-store'); res.json(summary); })
    .catch(next);
  router.get('/cycle', handler);
  router.post('/cycle', handler);
  router.get('/stats', (req, res, next) => binaryPublicStats(pool, { now })
    .then(stats => { res.set('Cache-Control', 'no-store'); res.json(stats); })
    .catch(next));
  return router;
}

// Authenticated page API: the read model carries this account's switch,
// and PUT/POST /settings is the only way that switch ever changes. The
// account always comes from the session, never from the body.
export function binaryRouter({ pool, now = Date.now }) {
  const router = express.Router();
  const wrap = fn => (req, res, next) => fn(req, res).catch(next);
  router.get('/signals', wrap(async (req, res) => {
    res.set('Cache-Control', 'no-store');
    res.json(await readBinaryState(pool, { now, accountId: req.user?.id || null }));
  }));
  const save = wrap(async (req, res) => {
    if (!req.user?.id) return res.status(401).json({ error: 'Sign in to continue.' });
    const patch = {};
    if ('enabled' in (req.body || {})) patch.enabled = req.body.enabled;
    if ('frequentTier' in (req.body || {})) patch.frequentTier = req.body.frequentTier;
    const settings = await saveBinarySettings(pool, req.user.id, patch);
    res.json({ settings });
  });
  router.put('/settings', save);
  router.post('/settings', save);
  return router;
}
