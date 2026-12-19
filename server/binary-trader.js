// Binary Expert Trader, rebuilt 2026-12-19 (docs/binary-trader-rebuild.md).
// One backtested setup — fade extremes — on closed Coinbase 1-minute
// candles, entered at 5-minute boundaries and settled against the exact
// candle that closes at expiry. Crypto only: Yahoo's EUR/GBP/AUD candles
// were degenerate (open=high=low=close, so they could never signal), and
// five days of USD/JPY and COMEX gold proved nothing either way, so forex
// stays out until there's a real feed and a real test. Signals are
// educational market analysis, not financial advice; OTC prices inside
// Pocket Option / Binomo can differ from Coinbase spot, and no trade is
// placed automatically anywhere.
//
// Timing, because a minute of delay costs about five points of win rate:
// the scheduler pings around :x4/:x9, so the cycle waits for the boundary
// itself, then fetches candles with an explicit start/end range. That
// detail matters — Coinbase's default candles response runs minutes
// behind and even revises closes (probed 2026-12-19 09:15 UTC: default
// newest candle 09:12 with a provisional close, explicit range already
// had the final 09:14 candle). If the boundary candle still hasn't
// appeared within the emission cutoff, the window is skipped rather than
// signalled late. Page polls only read; the deduped cycle is the only
// writer.
import express from 'express';
import { analyzeFade, limitPerWindow, settleExact, FADE_EXTREMES,
  BREAK_EVEN, ASSUMED_PAYOUT, expectancyPerUnit } from './binary-analysis.js';
export { rsi, FADE_EXTREMES } from './binary-analysis.js';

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
export const BOUNDARY_MS = EXPIRY_MINUTES * 60000;
// A cycle may start up to 2.5 minutes before its boundary (the scheduler
// pings ~50s early; GitHub's backup is sloppier) and waits for it. One
// that arrives just after a boundary still serves it, but nothing is
// emitted more than 60s in: the backtest's one-minute-late rate is ~54%,
// below break-even, so a late signal isn't a favour.
export const EARLY_MS = 150000;
export const EMISSION_CUTOFF_MS = 60000;

export function cycleTarget(nowMs) {
  const floor = Math.floor(nowMs / BOUNDARY_MS) * BOUNDARY_MS;
  if (nowMs - floor <= EMISSION_CUTOFF_MS) return floor;
  if (floor + BOUNDARY_MS - nowMs <= EARLY_MS) return floor + BOUNDARY_MS;
  return null; // mid-window: settle what's due, signal nothing
}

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

export async function createBinaryTables(db) {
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
  // Rebuild columns: which setup fired, the calibrated probability shown
  // at the time, and how many seconds into the window the signal actually
  // went out. Legacy rows keep setup NULL, which is how every live stat
  // below excludes the old engine without deleting its history.
  for (const column of [
    'setup VARCHAR(40) DEFAULT NULL',
    'calibrated_probability DECIMAL(5,4) DEFAULT NULL',
    'entry_delay_seconds INT DEFAULT NULL',
    'rsi INT DEFAULT NULL',
    'vol_ratio DECIMAL(8,3) DEFAULT NULL',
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
}

const decode = value => typeof value === 'string' ? JSON.parse(value) : value;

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

const sleepReal = ms => new Promise(resolve => setTimeout(resolve, ms));

// One cycle: wait for the boundary if the ping came early, fetch fresh
// candles, settle anything due against its exact expiry candle, evaluate
// the fade-extremes rule, keep at most two correlated signals, store and
// send them. The last-10 record is display only now — it doesn't steer
// anything, because ten trades can't tell an edge from noise.
export async function runBinaryCycle(pool, { telegram = null, fetcher = fetch,
  now = Date.now, sleep = sleepReal, source = 'sync', targetMs } = {}) {
  await ensureBinaryDayReset(pool, { now });
  const target = targetMs !== undefined ? targetMs : cycleTarget(now());
  if (target != null && now() < target + 2000)
    await sleep(target + 2000 - now()); // just past the close

  // Fetch, then give a lagging asset a few more tries inside the cutoff.
  const candlesByPair = new Map();
  const feedErrors = new Map();
  const fetchAsset = async asset => {
    try { candlesByPair.set(asset.pair, await fetchCandles(asset.product, fetcher, now())); }
    catch { feedErrors.set(asset.pair, true); }
  };
  await Promise.all(BINARY_ASSETS.map(fetchAsset));
  if (target != null) {
    const need = target / 1000 - 60;
    while (now() - target < EMISSION_CUTOFF_MS - 10000
        && BINARY_ASSETS.some(a => !(candlesByPair.get(a.pair) || []).some(c => c.time === need))) {
      await sleep(5000);
      await Promise.all(BINARY_ASSETS
        .filter(a => !(candlesByPair.get(a.pair) || []).some(c => c.time === need))
        .map(fetchAsset));
    }
  }

  // Settlement first, exact candle or pending. New-engine rows only:
  // legacy rows had arbitrary expiries and can't be graded honestly.
  let settledCount = 0;
  const [expired] = await pool.execute(
    `SELECT id, asset, direction, entry_price, expires_at FROM binary_signals
     WHERE result IS NULL AND setup IS NOT NULL AND expires_at <= UTC_TIMESTAMP(3)
     ORDER BY expires_at LIMIT 50`);
  for (const row of expired) {
    const settled = settleExact(candlesByPair.get(row.asset), {
      direction: row.direction, entryPrice: row.entry_price,
      expiresAtMs: new Date(row.expires_at).getTime() });
    if (!settled) continue; // candle missing: stays pending, never fabricated
    const [updated] = await pool.execute(
      'UPDATE binary_signals SET result=?, exit_price=? WHERE id=? AND result IS NULL',
      [settled.result, settled.exit, row.id]);
    if (updated.affectedRows) settledCount++;
  }

  let assets;
  if (target == null) {
    assets = BINARY_ASSETS.map(a => ({ pair: a.pair, kind: a.kind, price: null,
      rsi: null, volRatio: null, signal: null,
      reason: 'NO TRADE — mid-window. Signals are only taken at 5-minute candle boundaries, on the candle that closes there.' }));
  } else if (now() - target > EMISSION_CUTOFF_MS) {
    assets = BINARY_ASSETS.map(a => ({ pair: a.pair, kind: a.kind, price: null,
      rsi: null, volRatio: null, signal: null,
      reason: `NO TRADE — this cycle reached the boundary ${Math.round((now() - target) / 1000)}s late, past the ${EMISSION_CUTOFF_MS / 1000}s cutoff. A minute of delay costs about five points of win rate, so the window is skipped.` }));
  } else {
    assets = limitPerWindow(BINARY_ASSETS.map(a => feedErrors.has(a.pair) && !candlesByPair.has(a.pair)
      ? { pair: a.pair, kind: a.kind, price: null, rsi: null, volRatio: null, signal: null,
          reason: 'NO TRADE — price feed unavailable right now. Waiting.' }
      : evaluateAsset(a.pair, candlesByPair.get(a.pair) || [], target / 1000)));
  }

  const dropSignal = async signal => {
    if (!telegram) return { sent: 0, attempted: 0,
      errors: [{ code: 'not_configured', message: 'Telegram bot is not configured in this environment.' }] };
    const { formatBinarySignalMessage } = await import('./telegram.js');
    const [chats] = await pool.execute(
      'SELECT DISTINCT telegram_chat_id FROM automation_settings WHERE telegram_chat_id IS NOT NULL LIMIT 100');
    if (!chats.length) return { sent: 0, attempted: 0,
      errors: [{ code: 'no_linked_chats', message: 'No Telegram chat is linked to any Voltron account.' }] };
    let sent = 0; const errors = [];
    for (const { telegram_chat_id } of chats) {
      try {
        await telegram.send(telegram_chat_id, formatBinarySignalMessage(signal));
        sent++;
      } catch (error) {
        const entry = { code: error.code ?? 'internal',
          message: String(error.message || 'Telegram send failed').slice(0, 200) };
        errors.push(entry);
        console.warn('Binary signal Telegram drop failed:', entry.code, entry.message);
      }
    }
    return { sent, attempted: chats.length, errors };
  };

  const stored = [];
  if (target != null) {
    const entryAt = new Date(target), expiresAt = new Date(target + BOUNDARY_MS);
    for (const asset of assets) {
      if (!asset.signal) continue;
      const delay = Math.max(0, Math.round((now() - target) / 1000));
      const [insert] = await pool.execute(
        `INSERT IGNORE INTO binary_signals
         (asset, direction, entry_price, confidence, reasons, window_start, created_at,
          expires_at, setup, calibrated_probability, entry_delay_seconds, rsi, vol_ratio)
         VALUES (?, ?, ?, ?, ?, ?, UTC_TIMESTAMP(3), ?, ?, ?, ?, ?, ?)`,
        [asset.pair, asset.signal.direction, asset.price, asset.signal.confidence,
         JSON.stringify(asset.signal.reasons), entryAt, expiresAt,
         asset.signal.setup, asset.signal.probability, delay, asset.rsi, asset.volRatio]);
      asset.signal.entryAt = entryAt.toISOString();
      asset.signal.expiresAt = expiresAt.toISOString();
      if (insert.affectedRows) {
        const delivery = await dropSignal({ ...asset, entryAt, expiresAt, delaySeconds: delay });
        if (delivery.sent > 0)
          await pool.execute('UPDATE binary_signals SET notified=1 WHERE id=?', [insert.insertId]);
        stored.push({ pair: asset.pair, direction: asset.signal.direction,
          setup: asset.signal.setup, setupName: asset.signal.setupName,
          probability: asset.signal.probability, rsi: asset.rsi, volRatio: asset.volRatio,
          entryAt: entryAt.toISOString(), expiresAt: expiresAt.toISOString(),
          entryDelaySeconds: delay, telegramSent: delivery.sent,
          telegramAttempted: delivery.attempted, telegramErrors: delivery.errors });
      }
    }
  }

  // Retry a failed Telegram drop only while acting on it still resembles
  // the backtested trade: inside the first minute of the window.
  const telegramRetries = [];
  try {
    const [pending] = await pool.execute(
      `SELECT id, asset, direction, entry_price, confidence, reasons, window_start,
              expires_at, setup, calibrated_probability
       FROM binary_signals
       WHERE notified=0 AND setup IS NOT NULL
         AND window_start > UTC_TIMESTAMP(3) - INTERVAL 60 SECOND
         AND window_start <= UTC_TIMESTAMP(3)
       ORDER BY window_start DESC LIMIT 5`);
    for (const row of Array.isArray(pending) ? pending : []) {
      if (stored.some(item => item.pair === row.asset)) continue;
      const delivery = await dropSignal({ pair: row.asset, price: row.entry_price,
        signal: { direction: row.direction, confidence: row.confidence,
          setupName: FADE_EXTREMES.name,
          probability: Number(row.calibrated_probability) || FADE_EXTREMES.calibratedProbability,
          reasons: decode(row.reasons) || [] },
        entryAt: row.window_start, expiresAt: row.expires_at });
      if (delivery.sent > 0)
        await pool.execute('UPDATE binary_signals SET notified=1 WHERE id=?', [row.id]);
      telegramRetries.push({ pair: row.asset, direction: row.direction,
        telegramSent: delivery.sent, telegramAttempted: delivery.attempted,
        telegramErrors: delivery.errors });
    }
  } catch (error) {
    console.warn('Binary signal Telegram retry failed:', error.code || 'internal');
  }

  const waiting = assets.filter(a => !a.signal)
    .map(a => ({ pair: a.pair, reason: a.reason || 'NO TRADE — waiting.' }));
  const summary = { stored, settledCount, waiting, telegramRetries,
    boundaryAt: target == null ? null : new Date(target).toISOString(),
    setup: FADE_EXTREMES.id, assets };
  try {
    await pool.execute(
      `INSERT INTO binary_automation_runs
       (source, ran_at, stored_count, settled_count, waiting_count,
        effective_min_confidence, summary)
       VALUES (?, UTC_TIMESTAMP(3), ?, ?, ?, ?, ?)`,
      [source, stored.length, settledCount, waiting.length,
       Math.round(FADE_EXTREMES.calibratedProbability * 100), JSON.stringify(summary)]);
  } catch (error) {
    console.warn('Binary automation run record failed:', error.code || 'internal');
  }
  return { generatedAt: new Date(now()).toISOString(), automation: { source, ...summary },
    assets, stored, settledCount, waiting, boundaryAt: summary.boundaryAt };
}

// The page's read model. Reads only — no fetches, no signal writes, no
// settlement. The old page ran a full unthrottled cycle on every 30-second
// poll, which meant the first transient flicker in a window became the
// stored signal. Now the deduped cycle writes and the page shows its work.
export async function readBinaryState(pool, { now = Date.now } = {}) {
  await createBinaryTables(pool);
  const latest = await latestBinaryAutomation(pool).catch(() => null);
  const [history] = await pool.execute(
    `SELECT asset, direction, entry_price, exit_price, confidence, reasons,
            window_start, created_at, expires_at, result, setup,
            calibrated_probability, entry_delay_seconds, rsi, vol_ratio
     FROM binary_signals WHERE setup IS NOT NULL
     ORDER BY window_start DESC LIMIT 30`);
  const [settledRows] = await pool.execute(
    `SELECT asset, direction, result, setup FROM binary_signals
     WHERE setup IS NOT NULL AND result IS NOT NULL ORDER BY expires_at DESC`);
  const settled = Array.isArray(settledRows) ? settledRows : [];
  const tally = rows => {
    const won = rows.filter(r => r.result === 'won').length;
    const lost = rows.filter(r => r.result === 'lost').length;
    const draws = rows.filter(r => r.result === 'draw').length;
    return { won, lost, draws, n: won + lost,
      winRate: won + lost ? Number((won / (won + lost) * 100).toFixed(1)) : null,
      units: Number((won * ASSUMED_PAYOUT - lost).toFixed(2)) };
  };
  const group = key => Object.fromEntries(
    [...new Set(settled.map(r => r[key]))].map(v => [v, tally(settled.filter(r => r[key] === v))]));
  const nextBoundary = Math.ceil((now() + 1) / BOUNDARY_MS) * BOUNDARY_MS;
  return {
    generatedAt: new Date(now()).toISOString(),
    expiryMinutes: EXPIRY_MINUTES,
    setup: { ...FADE_EXTREMES, breakEven: Number((BREAK_EVEN * 100).toFixed(1)),
      assumedPayout: ASSUMED_PAYOUT, expectancyPerUnit: expectancyPerUnit() },
    droppedAssets: DROPPED_ASSETS,
    nextBoundaryAt: new Date(nextBoundary).toISOString(),
    lastCycle: latest && { source: latest.source, ranAt: latest.ranAt,
      boundaryAt: latest.summary?.boundaryAt ?? null,
      storedCount: latest.storedCount, settledCount: latest.settledCount },
    assets: latest?.summary?.assets || BINARY_ASSETS.map(a => ({
      pair: a.pair, kind: a.kind, price: null, rsi: null, volRatio: null, signal: null,
      reason: 'NO TRADE — no cycle has run under the new engine yet. The first boundary will fill this in.' })),
    platforms: ['Pocket Option', 'Binomo'],
    history: (Array.isArray(history) ? history : []).map(h => ({ ...h, reasons: decode(h.reasons) })),
    last10: performance(settled, 10),
    live: { overall: tally(settled), byAsset: group('asset'),
      byDirection: group('direction'), bySetup: group('setup'),
      note: 'Live record of the new engine only, settled against the exact Coinbase candle that closes at expiry. Judge it after a few hundred trades, not ten — at a true 59%, the last 10 will often look broken or brilliant by chance alone.' },
    honesty: {
      target8020: 'An 80% win rate was not reachable at any useful frequency. The strictest filter combination in 120 days of data hit 80.0% on 15 trades, which is noise; the leading real rule reached 80% on exactly one of 121 days. High-50s on spot is what the data supports.',
      otc: 'Whether ~59% on Coinbase spot survives Pocket Option/Binomo OTC quotes is unknown. The median favourable move is only 0.28 ATR, and a 0.2 ATR quote haircut takes the backtest to about 52–54%. Forward logging here measures spot; compare it with your platform results before staking real money.',
      oldEngine: 'The previous confluence engine won 46.1% over 8,464 backtested signals, and its 85–90% "confidence" band won 47.7%. Its history is kept in the database but excluded from every number on this page.',
    },
    disclaimer: 'Educational signals from Coinbase spot prices, not financial advice. Pocket Option and Binomo OTC prices can differ, binary trades can lose the full stake, and no trade is placed for you.',
  };
}

// Public trigger, one real cycle per boundary. The claim key is the target
// boundary (not the ping's own window), so a ping at :x4:11 and another at
// :x5:30 are the same cycle.
export async function runThrottledBinaryCycle(pool, { telegram = null,
  fetcher = fetch, now = Date.now, sleep = sleepReal } = {}) {
  await createBinaryTables(pool);
  const target = cycleTarget(now());
  const claimKey = new Date(target ?? Math.floor(now() / BOUNDARY_MS) * BOUNDARY_MS);
  const [claim] = await pool.execute(
    `INSERT IGNORE INTO binary_cycle_claims (window_start, claimed_at)
     VALUES (?, UTC_TIMESTAMP(3))`, [claimKey]);
  const shape = (ran, summary, note) => ({ ran, deduped: !ran,
    boundaryAt: target == null ? null : new Date(target).toISOString(),
    nextBoundaryAt: new Date(Math.ceil((now() + 1) / BOUNDARY_MS) * BOUNDARY_MS).toISOString(),
    setup: FADE_EXTREMES.id, calibratedProbability: FADE_EXTREMES.calibratedProbability,
    stored: summary?.stored || [], settledCount: summary?.settledCount || 0,
    waiting: summary?.waiting || [], ...(note ? { note } : {}) });
  if (!claim.affectedRows) {
    const latest = await latestBinaryAutomation(pool).catch(() => null);
    const fresh = latest?.summary?.boundaryAt === (target == null ? null : new Date(target).toISOString());
    return shape(false, fresh ? latest.summary : null, fresh
      ? 'A cycle already ran for this boundary; returning its summary.'
      : 'A cycle is already running for this boundary.');
  }
  try {
    const result = await runBinaryCycle(pool,
      { telegram, fetcher, now, sleep, source: 'trigger', targetMs: target });
    return { ...shape(true, result.automation), generatedAt: result.generatedAt };
  } catch (error) {
    await pool.execute('DELETE FROM binary_cycle_claims WHERE window_start = ?',
      [claimKey]).catch(() => {});
    throw error;
  }
}

export function binaryCycleRouter({ pool, telegram = null, fetcher = fetch, now = Date.now, sleep }) {
  const router = express.Router();
  const handler = (req, res, next) => runThrottledBinaryCycle(pool,
    { telegram, fetcher, now, ...(sleep ? { sleep } : {}) })
    .then(summary => { res.set('Cache-Control', 'no-store'); res.json(summary); })
    .catch(next);
  router.get('/cycle', handler);
  router.post('/cycle', handler);
  return router;
}

export function binaryRouter({ pool, now = Date.now }) {
  const router = express.Router();
  const wrap = fn => (req, res, next) => fn(req, res).catch(next);
  router.get('/signals', wrap(async (req, res) => {
    res.json(await readBinaryState(pool, { now }));
  }));
  return router;
}
