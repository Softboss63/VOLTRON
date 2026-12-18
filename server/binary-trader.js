// Binary Expert Trader: short-expiry direction signals for Pocket Option /
// Binomo style trades, computed from real spot prices (Coinbase public
// candles). A signal only fires when trend, momentum and RSI agree; otherwise
// the honest answer is "no signal". Signals are educational market analysis,
// not financial advice and never a guarantee. OTC prices inside Pocket
// Option / Binomo can differ from the spot reference price used here, and no
// trade is placed automatically on either platform.
import express from 'express';
import { cached } from './cache.js';
import { analyze, MIN_SIGNAL_CONFIDENCE } from './binary-analysis.js';
export { rsi, MIN_SIGNAL_CONFIDENCE } from './binary-analysis.js';

export const BINARY_ASSETS = Object.freeze([
  { pair: 'BTC/USD', product: 'BTC-USD', kind: 'crypto' },
  { pair: 'ETH/USD', product: 'ETH-USD', kind: 'crypto' },
  { pair: 'SOL/USD', product: 'SOL-USD', kind: 'crypto' },
  { pair: 'XRP/USD', product: 'XRP-USD', kind: 'crypto' },
  { pair: 'EUR/USD', product: 'EURUSD=X', kind: 'forex' },
  { pair: 'GBP/USD', product: 'GBPUSD=X', kind: 'forex' },
  { pair: 'USD/JPY', product: 'USDJPY=X', kind: 'forex' },
  { pair: 'AUD/USD', product: 'AUDUSD=X', kind: 'forex' },
  { pair: 'XAU/USD', product: 'GC=F', kind: 'forex' },
]);
export const EXPIRY_MINUTES = 5;

// candles: oldest-first 1-minute OHLCV. Analysis lives in binary-analysis.js.
export function evaluateAsset(pair, candles, kind = 'crypto') {
  const result = analyze(candles, kind);
  if (!result) return { pair, kind, price: candles.at(-1)?.close ?? null, signal: null,
    reason: 'Not enough price history yet.' };
  return { pair, kind, ...result };
}

export async function fetchCandles(product, fetcher = fetch) {
  const res = await fetcher(
    `https://api.exchange.coinbase.com/products/${product}/candles?granularity=60`,
    { headers: { Accept: 'application/json', 'User-Agent': 'Voltron' }, signal: AbortSignal.timeout(10000) });
  if (!res.ok) throw Object.assign(new Error(`Price feed unavailable for ${product}`), { status: 502 });
  const rows = await res.json();
  // Coinbase: [time, low, high, open, close, volume], newest first.
  return rows.map(([time, low, high, open, close, volume]) => ({ time, open, high, low, close, volume })).reverse().slice(-180);
}

export async function fetchForexCandles(symbol, fetcher = fetch) {
  const res = await fetcher(
    `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?interval=1m&range=1d`,
    { headers: { Accept: 'application/json', 'User-Agent': 'Mozilla/5.0' }, signal: AbortSignal.timeout(10000) });
  if (!res.ok) throw Object.assign(new Error(`Price feed unavailable for ${symbol}`), { status: 502 });
  const body = await res.json();
  const result = body?.chart?.result?.[0];
  const times = result?.timestamp || [];
  const quote = result?.indicators?.quote?.[0] || {};
  return times.map((time, i) => ({ time, open: quote.open?.[i], high: quote.high?.[i],
      low: quote.low?.[i], close: quote.close?.[i], volume: quote.volume?.[i] }))
    .filter(c => [c.open, c.high, c.low, c.close].every(Number.isFinite)).slice(-180);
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
  await db.query(`CREATE TABLE IF NOT EXISTS binary_automation_runs (
    id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
    source VARCHAR(24) NOT NULL, ran_at DATETIME(3) NOT NULL,
    stored_count INT NOT NULL DEFAULT 0, settled_count INT NOT NULL DEFAULT 0,
    waiting_count INT NOT NULL DEFAULT 0, effective_min_confidence INT NOT NULL,
    summary JSON DEFAULT NULL, INDEX ran (ran_at)
  ) ENGINE=InnoDB`);
  // One claim row per 5-minute window for the public cycle trigger: the
  // primary key is the abuse guard, so any number of pings in a window
  // runs at most one real cycle across all serverless instances.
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
      : winRate >= 70 ? 'Strong' : winRate >= 56 ? 'Profitable at 80% payout'
      : winRate >= 45 ? 'Below break-even' : 'Poor — signals need work',
    byDirection: split('direction'), byAsset: split('asset'),
  };
}

// Adaptive quality gate (Frankin, 2026-12-18): target a 90% win rate over
// each last-10 settled set. This is honest feedback control, not a promise:
// when the last-10 win rate is below 90% the trader gets pickier — the
// effective confidence floor rises above the 70% base, conflicting evidence
// is tolerated less, and assets/directions that have been losing recently
// must clear a higher bar. As the win rate recovers to 90%+ the gate relaxes
// back to 70%, never below. Learning uses only settled stored signals.
export const TARGET_WIN_RATE = 90;
export function adaptiveQuality(settled) {
  const last10 = performance(settled, 10);
  const decisive = last10.won + last10.lost;
  const base = { targetWinRate: TARGET_WIN_RATE, baseMinConfidence: MIN_SIGNAL_CONFIDENCE,
    last10WinRate: last10.winRate, last10Won: last10.won, last10Lost: last10.lost,
    sampleSize: decisive, assetPenalties: {}, directionPenalties: {} };
  if (decisive < 5) return { ...base, mode: 'collecting',
    effectiveMinConfidence: MIN_SIGNAL_CONFIDENCE, maxAgainst: null,
    reason: `Collecting settled results (${decisive} of last 10 decisive) — base ${MIN_SIGNAL_CONFIDENCE}% floor applies until there is enough evidence to adapt.` };
  if (last10.winRate >= TARGET_WIN_RATE) return { ...base, mode: 'relaxed',
    effectiveMinConfidence: MIN_SIGNAL_CONFIDENCE, maxAgainst: null,
    reason: `Last-10 win rate ${last10.winRate}% meets the ${TARGET_WIN_RATE}% target — gate relaxed to the ${MIN_SIGNAL_CONFIDENCE}% floor.` };
  const effectiveMinConfidence = Math.min(88,
    MIN_SIGNAL_CONFIDENCE + Math.ceil((TARGET_WIN_RATE - last10.winRate) / 2));
  // Penalise recently losing assets/directions (last 20 settled).
  const recent = settled.slice(0, 20);
  const tally = key => {
    const map = {};
    for (const t of recent) {
      if (t.result === 'draw') continue;
      map[t[key]] ??= { won: 0, lost: 0 };
      map[t[key]][t.result]++;
    }
    return map;
  };
  for (const [asset, r] of Object.entries(tally('asset')))
    if (r.lost >= 2 && r.lost > r.won) base.assetPenalties[asset] = 3;
  for (const [direction, r] of Object.entries(tally('direction')))
    if (r.lost >= 3 && r.lost > r.won) base.directionPenalties[direction] = 2;
  return { ...base, mode: 'tightened', effectiveMinConfidence,
    maxAgainst: last10.winRate < 70 ? 1 : 2,
    reason: `Last-10 win rate ${last10.winRate}% (${last10.won}W-${last10.lost}L) is below the ${TARGET_WIN_RATE}% target — gate tightened: minimum confidence ${effectiveMinConfidence}%, at most ${last10.winRate < 70 ? 1 : 2} conflicting signal(s), extra bar for recently losing assets/directions. It relaxes back toward ${MIN_SIGNAL_CONFIDENCE}% as results recover.` };
}

// Apply the adaptive gate to one evaluated asset; returns it mutated.
export function applyAdaptiveGate(asset, adaptation) {
  if (!asset.signal) return asset;
  const required = Math.min(89, adaptation.effectiveMinConfidence
    + (adaptation.assetPenalties[asset.pair] || 0)
    + (adaptation.directionPenalties[asset.signal.direction] || 0));
  const against = asset.signal.against?.length || 0;
  if (asset.signal.confidence < required) {
    asset.reason = `NO TRADE — ${asset.signal.confidence}% confidence is below the current ${required}% adaptive minimum (base ${MIN_SIGNAL_CONFIDENCE}%, tightened while last-10 win rate is ${adaptation.last10WinRate}% vs ${TARGET_WIN_RATE}% target). Waiting for a stronger setup.`;
    asset.signal = null;
  } else if (adaptation.maxAgainst != null && against > adaptation.maxAgainst) {
    asset.reason = `NO TRADE — ${against} conflicting signals while the gate is tightened (last-10 win rate ${adaptation.last10WinRate}% vs ${TARGET_WIN_RATE}% target). Waiting for cleaner confluence.`;
    asset.signal = null;
  }
  return asset;
}

// Latest automatic binary cycle (GitHub sync or 5-minute trigger), for
// /api/health verification without a login: when predictions last ran
// unattended, how many were stored/settled, and why the rest are
// waiting. No account data.
export async function latestBinaryAutomation(db) {
  await createBinaryTables(db);
  const [rows] = await db.execute(
    `SELECT source, ran_at, stored_count, settled_count, waiting_count,
            effective_min_confidence, summary FROM binary_automation_runs
     WHERE source IN ('sync', 'trigger') ORDER BY ran_at DESC LIMIT 1`);
  const row = rows?.[0];
  if (!row) return null;
  const ranAt = row.ran_at instanceof Date ? row.ran_at.toISOString()
    : String(row.ran_at).replace(' ', 'T') + (String(row.ran_at).endsWith('Z') ? '' : 'Z');
  return { source: row.source, ranAt, storedCount: Number(row.stored_count) || 0,
    settledCount: Number(row.settled_count) || 0,
    waitingCount: Number(row.waiting_count) || 0,
    effectiveMinConfidence: Number(row.effective_min_confidence) || MIN_SIGNAL_CONFIDENCE,
    summary: decode(row.summary) };
}

// One full Binary Expert Trader cycle: fetch candles for every asset,
// settle expired predictions, apply the 70% floor, the three strategy
// gates (inside analyze) and the adaptive gate, store at most one new
// signal per asset per 5-minute window, and drop new signals in Telegram.
// Callable outside the web app so the free GitHub Actions sync can keep
// predictions flowing without anyone keeping the trader page open.
// Telegram delivery is awaited, so a one-shot sync process cannot exit
// before the message is sent. Nothing here lowers the floor or weakens a
// gate to force a signal: no qualifying setup means NO TRADE waiting.
export async function runBinaryCycle(pool, { telegram = null, fetcher = fetch,
  now = Date.now, source = 'sync' } = {}) {
  const countingReset = await ensureBinaryDayReset(pool, { now });
  const countingEpoch = countingReset?.resetAtDb || '1970-01-01 00:00:00.000';

  const evaluated = await Promise.allSettled(BINARY_ASSETS.map(async asset => {
    const candles = await cached('binary-candles:' + asset.product,
      { ttlSeconds: 25, staleSeconds: 300 }, () => asset.kind === 'forex'
        ? fetchForexCandles(asset.product, fetcher)
        : fetchCandles(asset.product, fetcher));
    return { asset, candles, evaluated: evaluateAsset(asset.pair, candles, asset.kind) };
  }));
  const assets = evaluated.map((result, i) => result.status === 'fulfilled' ? result.value.evaluated
    : { pair: BINARY_ASSETS[i].pair, kind: BINARY_ASSETS[i].kind, price: null, signal: null, reason: 'NO TRADE — price feed unavailable right now. Waiting.' });
  // Defence in depth: analysis already enforces the floor, but nothing
  // below 70% may be presented, stored or dropped in Telegram as a signal.
  for (const asset of assets) {
    if (asset.signal && asset.signal.confidence < MIN_SIGNAL_CONFIDENCE) {
      asset.reason = `NO TRADE — setup confidence ${asset.signal.confidence}% is below the ${MIN_SIGNAL_CONFIDENCE}% minimum. Waiting for a stronger setup.`;
      asset.signal = null;
    }
  }
  const candlesByPair = new Map(evaluated.filter(r => r.status === 'fulfilled')
    .map(r => [r.value.asset.pair, r.value.candles]));

  // Settle expired predictions first, so last-10 counting and the
  // adaptive gate progress even when nobody opens the page.
  let settledCount = 0;
  const [expired] = await pool.execute(
    `SELECT id, asset, direction, entry_price, expires_at FROM binary_signals
     WHERE result IS NULL AND created_at >= ? AND expires_at <= UTC_TIMESTAMP(3)
     ORDER BY expires_at LIMIT 20`, [countingEpoch]);
  for (const row of expired) {
    const candles = candlesByPair.get(row.asset) || [];
    // Exit price = close of the candle covering the expiry minute, so a
    // late run cannot rewrite the result with a later price.
    const expiry = new Date(row.expires_at).getTime();
    const candle = candles.find(c => c.time * 1000 + 60000 >= expiry) || candles.at(-1);
    const exit = candle?.close;
    if (!Number.isFinite(exit)) continue;
    const entry = Number(row.entry_price);
    const result = exit === entry ? 'draw'
      : (row.direction === 'CALL') === (exit > entry) ? 'won' : 'lost';
    const [updated] = await pool.execute(
      'UPDATE binary_signals SET result=?, exit_price=? WHERE id=? AND result IS NULL',
      [result, exit, row.id]);
    if (updated.affectedRows) settledCount++;
  }

  const [settledRows] = await pool.execute(
    `SELECT asset, direction, result, confidence, created_at FROM binary_signals
     WHERE result IS NOT NULL AND created_at >= ? ORDER BY expires_at DESC LIMIT 50`,
    [countingEpoch]);
  const settled = settledRows;
  const adaptation = adaptiveQuality(settled);
  for (const asset of assets) applyAdaptiveGate(asset, adaptation);

  // Returns delivery reality, not just a count: attempted chats, sends
  // that Telegram accepted, and sanitized errors (code + description,
  // never the token or chat id) for the cycle summary / health. On
  // 2026-12-18 PUT drops failed with Telegram 400 (unescaped "<" in EMA
  // reasons) while notified was already set and only the code was logged.
  const dropSignal = async signal => {
    if (!telegram) return { sent: 0, attempted: 0,
      errors: [{ code: 'not_configured', message: 'Telegram bot is not configured in this environment.' }] };
    const { formatBinarySignalMessage } = await import('./telegram.js');
    const [chats] = await pool.execute(
      'SELECT DISTINCT telegram_chat_id FROM automation_settings WHERE telegram_chat_id IS NOT NULL LIMIT 100');
    if (!chats.length) return { sent: 0, attempted: 0,
      errors: [{ code: 'no_linked_chats', message: 'No Telegram chat is linked to any Voltron account.' }] };
    let sent = 0;
    const errors = [];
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

  // One signal per asset per 5-minute window; new ones drop in Telegram.
  const windowStart = new Date(Math.floor(now() / (EXPIRY_MINUTES * 60000)) * EXPIRY_MINUTES * 60000);
  const stored = [];
  for (const asset of assets) {
    if (!asset.signal) continue;
    const expiresAt = new Date(now() + EXPIRY_MINUTES * 60000);
    const [insert] = await pool.execute(
      `INSERT IGNORE INTO binary_signals
       (asset, direction, entry_price, confidence, reasons, window_start, created_at, expires_at)
       VALUES (?, ?, ?, ?, ?, ?, UTC_TIMESTAMP(3), ?)`,
      [asset.pair, asset.signal.direction, asset.price, asset.signal.confidence,
       JSON.stringify(asset.signal.reasons), windowStart, expiresAt]);
    asset.signal.expiresAt = expiresAt.toISOString();
    if (insert.affectedRows) {
      const delivery = await dropSignal({ ...asset, expiresAt });
      // notified means Telegram actually accepted it for at least one
      // linked chat; a failed drop stays unnotified instead of being
      // marked delivered before the send was even attempted.
      if (delivery.sent > 0)
        await pool.execute('UPDATE binary_signals SET notified=1 WHERE id=?', [insert.insertId]);
      stored.push({ pair: asset.pair, direction: asset.signal.direction,
        confidence: asset.signal.confidence, strategy: asset.signal.strategy || null,
        expiresAt: expiresAt.toISOString(), telegramSent: delivery.sent,
        telegramAttempted: delivery.attempted, telegramErrors: delivery.errors });
    }
  }

  // Retry a drop that failed earlier in its life (transient Telegram or
  // network error) while the signal is still actionable: unnotified and
  // at least a minute from expiry. Expired signals are never resent.
  const telegramRetries = [];
  try {
    const [pending] = await pool.execute(
      `SELECT id, asset, direction, entry_price, confidence, reasons, expires_at
       FROM binary_signals
       WHERE notified=0 AND created_at >= ?
         AND expires_at > UTC_TIMESTAMP(3) + INTERVAL 60 SECOND
       ORDER BY created_at DESC LIMIT 5`, [countingEpoch]);
    for (const row of Array.isArray(pending) ? pending : []) {
      if (stored.some(item => item.pair === row.asset)) continue;
      const delivery = await dropSignal({ pair: row.asset, price: row.entry_price,
        signal: { direction: row.direction, confidence: row.confidence,
          reasons: decode(row.reasons) || [] },
        expiresAt: row.expires_at });
      if (delivery.sent > 0)
        await pool.execute('UPDATE binary_signals SET notified=1 WHERE id=?', [row.id]);
      telegramRetries.push({ pair: row.asset, direction: row.direction,
        telegramSent: delivery.sent, telegramAttempted: delivery.attempted,
        telegramErrors: delivery.errors });
    }
  } catch (error) {
    console.warn('Binary signal Telegram retry failed:', error.code || 'internal');
  }

  const [history] = await pool.execute(
    `SELECT asset, direction, entry_price, exit_price, confidence, reasons,
            created_at, expires_at, result FROM binary_signals
     WHERE created_at >= ? ORDER BY created_at DESC LIMIT 20`, [countingEpoch]);
  const decodedHistory = history.map(h => ({ ...h, reasons: decode(h.reasons) }));
  const waiting = assets.filter(a => !a.signal)
    .map(a => ({ pair: a.pair, reason: a.reason || 'NO TRADE — waiting.' }));
  const summary = { stored, settledCount, waiting, telegramRetries,
    effectiveMinConfidence: adaptation.effectiveMinConfidence,
    adaptationMode: adaptation.mode };
  // Record the cycle so production can be verified without a login and
  // Frankin can see predictions are flowing (or honestly waiting).
  try {
    await pool.execute(
      `INSERT INTO binary_automation_runs
       (source, ran_at, stored_count, settled_count, waiting_count,
        effective_min_confidence, summary)
       VALUES (?, UTC_TIMESTAMP(3), ?, ?, ?, ?, ?)`,
      [source, stored.length, settledCount, waiting.length,
       adaptation.effectiveMinConfidence, JSON.stringify(summary)]);
  } catch (error) {
    console.warn('Binary automation run record failed:', error.code || 'internal');
  }
  return {
    generatedAt: new Date(now()).toISOString(), expiryMinutes: EXPIRY_MINUTES,
    minConfidence: MIN_SIGNAL_CONFIDENCE,
    countingReset: countingReset && { lagosDate: countingReset.lagosDate,
      deletedCount: countingReset.deletedCount, resetAt: countingReset.resetAt },
    effectiveMinConfidence: adaptation.effectiveMinConfidence,
    adaptation,
    automation: { source, ...summary },
    platforms: ['Pocket Option', 'Binomo'], assets,
    history: decodedHistory,
    last10Predictions: decodedHistory.slice(0, 10),
    record: {
      settled: settled.length,
      won: settled.filter(h => h.result === 'won').length,
      lost: settled.filter(h => h.result === 'lost').length,
    },
    last10: performance(settled, 10),
    last50: performance(settled, 50),
    disclaimer: 'Educational signals from spot prices, not financial advice. Pocket Option and Binomo OTC prices can differ, binary trades can lose the full stake, and no trade is placed for you.',
  };
}

// Prompt prediction flow (2026-12-18): the GitHub Actions schedule often
// fires every 30-60 minutes, so predictions could stall for an hour.
// This throttled trigger lets Muse's scheduler (or any uptime pinger)
// call every 5 minutes. It is safe to expose publicly: a database claim
// row per 5-minute window means at most one real cycle runs per window
// across all instances, extra pings return the recorded summary, and
// the response carries only counts and waiting reasons — no user data,
// no history. The 70% floor and all gates are exactly runBinaryCycle's.
export async function runThrottledBinaryCycle(pool, { telegram = null,
  fetcher = fetch, now = Date.now } = {}) {
  await createBinaryTables(pool);
  const windowMs = EXPIRY_MINUTES * 60000;
  const windowStart = new Date(Math.floor(now() / windowMs) * windowMs);
  const [claim] = await pool.execute(
    `INSERT IGNORE INTO binary_cycle_claims (window_start, claimed_at)
     VALUES (?, UTC_TIMESTAMP(3))`, [windowStart]);
  if (!claim.affectedRows) {
    const latest = await latestBinaryAutomation(pool).catch(() => null);
    const fresh = latest && Date.parse(latest.ranAt) >= windowStart.getTime();
    return { ran: false, deduped: true, windowStart: windowStart.toISOString(),
      nextWindowAt: new Date(windowStart.getTime() + windowMs).toISOString(),
      minConfidence: MIN_SIGNAL_CONFIDENCE,
      effectiveMinConfidence: latest?.effectiveMinConfidence ?? MIN_SIGNAL_CONFIDENCE,
      stored: fresh ? latest.summary?.stored || [] : [],
      settledCount: fresh ? latest.settledCount : 0,
      waiting: fresh ? latest.summary?.waiting || [] : [],
      note: fresh
        ? 'A cycle already ran in this 5-minute window; returning its summary.'
        : 'A cycle is already running in this 5-minute window.' };
  }
  try {
    const result = await runBinaryCycle(pool,
      { telegram, fetcher, now, source: 'trigger' });
    return { ran: true, deduped: false, windowStart: windowStart.toISOString(),
      nextWindowAt: new Date(windowStart.getTime() + windowMs).toISOString(),
      generatedAt: result.generatedAt, minConfidence: result.minConfidence,
      effectiveMinConfidence: result.effectiveMinConfidence,
      adaptationMode: result.adaptation.mode,
      stored: result.automation.stored,
      settledCount: result.automation.settledCount,
      waiting: result.automation.waiting };
  } catch (error) {
    // Release the claim so the next ping can retry this window; stored
    // signals are already deduped per asset/window, so a retry is safe.
    await pool.execute('DELETE FROM binary_cycle_claims WHERE window_start = ?',
      [windowStart]).catch(() => {});
    throw error;
  }
}

// Public, abuse-safe trigger: GET or POST, summary only. Mounted before
// the authenticated binary router in server/index.js.
export function binaryCycleRouter({ pool, telegram = null, fetcher = fetch, now = Date.now }) {
  const router = express.Router();
  const handler = (req, res, next) => runThrottledBinaryCycle(pool,
    { telegram, fetcher, now })
    .then(summary => { res.set('Cache-Control', 'no-store'); res.json(summary); })
    .catch(next);
  router.get('/cycle', handler);
  router.post('/cycle', handler);
  return router;
}

export function binaryRouter({ pool, telegram = null, fetcher = fetch, now = Date.now }) {
  const router = express.Router();
  const wrap = fn => (req, res, next) => fn(req, res).catch(next);
  router.get('/signals', wrap(async (req, res) => {
    res.json(await runBinaryCycle(pool, { telegram, fetcher, now, source: 'page' }));
  }));
  return router;
}
