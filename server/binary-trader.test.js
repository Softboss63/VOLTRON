import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import request from 'supertest';
import { evaluateAsset, binaryRouter, performance, ensureBinaryDayReset,
  BINARY_DAY_RESET, runBinaryCycle, runThrottledBinaryCycle, binaryCycleRouter,
  cycleTarget, fetchCandles, readBinaryState, BINARY_ASSETS } from './binary-trader.js';
import { analyzeFade, settleExact, limitPerWindow, FADE_EXTREMES, BREAK_EVEN,
  expectancyPerUnit } from './binary-analysis.js';
import { formatBinarySignalMessage } from './telegram.js';

const B = 1800000000; // a 5-minute boundary, epoch seconds
// 180 closed 1-minute candles ending at the boundary: quiet, then a sharp
// move so RSI goes extreme while ATR14 expands past ATR60.
function series(dir = -1, steps = 12, mag = 0.5, boundary = B) {
  let p = 100; const closes = [];
  for (let i = 0; i < 180 - steps; i++) closes.push(p += (i % 2 ? 0.02 : -0.02));
  for (let i = 0; i < steps; i++) closes.push(p += dir * mag);
  return closes.map((close, i) => {
    const open = i ? closes[i - 1] : close;
    return { time: boundary - 60 - (179 - i) * 60, open, close, volume: 10,
      high: Math.max(open, close) + 0.01, low: Math.min(open, close) - 0.01 };
  });
}
const quiet = () => series(0, 0, 0);
const steadyFall = () => {
  let p = 100; const closes = [];
  for (let i = 0; i < 180; i++) closes.push(p -= 0.1);
  return closes.map((close, i) => { const open = i ? closes[i - 1] : close + 0.1;
    return { time: B - 60 - (179 - i) * 60, open, close, volume: 10,
      high: open + 0.01, low: close - 0.01 }; });
};

test('fade extremes: oversold CALL, overbought PUT, calibrated 59%, nothing else', () => {
  const call = analyzeFade(series(-1), B);
  assert.equal(call.signal.direction, 'CALL');
  assert.ok(call.rsi <= 25 && call.volRatio > 1.2);
  assert.equal(call.signal.probability, 0.59);
  assert.equal(call.signal.confidence, 59, 'legacy column carries the measured rate, not 70-90');
  assert.equal(call.price, series(-1).at(-1).close, 'entry is the boundary candle close');
  const put = analyzeFade(series(1), B);
  assert.equal(put.signal.direction, 'PUT');
  assert.ok(put.rsi >= 75);
  // The old engine bought this climb; the rebuild fades it.
  assert.match(put.signal.reasons.join(' '), /59\.6% over 1,669/);
  assert.equal(analyzeFade(quiet(), B).signal, null);
  assert.match(analyzeFade(quiet(), B).reason, /isn't extreme/);
  const steady = analyzeFade(steadyFall(), B);
  assert.equal(steady.signal, null, 'extreme RSI without expanding volatility was not the proven rule');
  assert.match(steady.reason, /volatility isn't expanding/);
  assert.ok(FADE_EXTREMES.calibratedProbability > BREAK_EVEN);
  assert.equal(Number((BREAK_EVEN * 100).toFixed(1)), 55.6);
  assert.ok(expectancyPerUnit() > 0);
});

test('staleness, gaps, degenerate candles and forming candles never signal', () => {
  // Saturday gold, in spirit: the newest candle closed 11 hours ago.
  const stale = series(-1).map(c => ({ ...c, time: c.time - 11 * 3600 }));
  assert.match(analyzeFade(stale, B).reason, /Stale data never signals/);
  // Forming candle present, boundary candle missing: still nothing.
  const forming = [...series(-1).slice(0, -1),
    { time: B, open: 94, close: 93, high: 94, low: 93, volume: 1 }];
  assert.equal(analyzeFade(forming, B).signal, null);
  // Outage stretched the window.
  const gappy = series(-1).map((c, i) => i < 90 ? { ...c, time: c.time - 3600 } : c);
  assert.match(analyzeFade(gappy, B).reason, /gaps/);
  // Yahoo EUR/GBP/AUD shape.
  const flat = series(-1).map(c => ({ ...c, open: c.close, high: c.close, low: c.close }));
  assert.match(analyzeFade(flat, B).reason, /degenerate/);
  assert.equal(analyzeFade(series(-1), B + 60).signal, null, 'boundaries only');
  assert.deepEqual(BINARY_ASSETS.map(a => a.pair), ['BTC/USD', 'ETH/USD', 'SOL/USD', 'XRP/USD']);
});

test('correlation limit keeps the two most extreme and labels the rest', () => {
  const assets = [
    { pair: 'BTC/USD', rsi: 1, signal: { direction: 'CALL', extremity: 49 } },
    { pair: 'ETH/USD', rsi: 20, signal: { direction: 'CALL', extremity: 30 } },
    { pair: 'SOL/USD', rsi: 5, signal: { direction: 'CALL', extremity: 45 } },
    { pair: 'XRP/USD', rsi: 24, signal: { direction: 'CALL', extremity: 26 } },
  ];
  limitPerWindow(assets);
  assert.deepEqual(assets.filter(a => a.signal).map(a => a.pair), ['BTC/USD', 'SOL/USD']);
  assert.match(assets[1].reason, /16 in a row/);
});

test('settlement uses the exact expiry candle or stays pending', () => {
  const expiry = (B + 300) * 1000;
  const candles = [{ time: B + 240, close: 95 }, { time: B + 300, close: 90 }];
  assert.deepEqual(settleExact(candles, { direction: 'CALL', entryPrice: 94, expiresAtMs: expiry }),
    { exit: 95, result: 'won' });
  assert.equal(settleExact([{ time: B + 300, close: 90 }, { time: B - 60, close: 94 }],
    { direction: 'CALL', entryPrice: 94, expiresAtMs: expiry }), null,
    'no covering-candle or latest-candle fabrication');
  // DECIMAL(24,8) rounding must not invent a win from an identical price.
  assert.equal(settleExact([{ time: B + 240, close: 3677.89990234375 }],
    { direction: 'CALL', entryPrice: '3677.89990234', expiresAtMs: expiry }).result, 'draw');
});

test('cycle target: early ping waits for its boundary, mid-window signals nothing', () => {
  const boundary = B * 1000;
  assert.equal(cycleTarget(boundary - 49000), boundary, 'the :x4:11 scheduler ping');
  assert.equal(cycleTarget(boundary + 30000), boundary);
  assert.equal(cycleTarget(boundary + 100000), null);
  assert.equal(cycleTarget(boundary + 299000), boundary + 300000);
});

test('candles are fetched with an explicit range, never the stale default', async () => {
  let url;
  const candles = await fetchCandles('BTC-USD', async u => {
    url = String(u);
    return { ok: true, json: async () => [[B - 60, 93, 95, 94, 94.5, 10], [B - 120, 94, 96, 95, 94, 9]] };
  }, B * 1000 + 3000);
  assert.match(url, /start=.*&end=/);
  assert.deepEqual(candles.map(c => c.time), [B - 120, B - 60]);
  assert.equal(candles[1].close, 94.5);
});

// In-memory pool that records every write, so "the page doesn't write" and
// "one signal per asset per boundary" are assertions, not hopes.
function fakePool({ pending = [], history = [], settled = [], runs = [] } = {}) {
  const state = { signals: [], runs, claims: new Set(), writes: [], settledUpdates: [] };
  const pool = {
    state,
    async query() { return [[]]; },
    async execute(sql, args = []) {
      if (/^\s*(INSERT|UPDATE|DELETE)/.test(sql)) state.writes.push(sql.slice(0, 60));
      if (sql.includes('FROM binary_signal_resets'))
        return [[{ lagos_date: '2026-12-18', deleted_count: 0, remaining_today_count: 0, reset_at: '2026-12-18 07:55:00.000' }]];
      if (sql.includes('INSERT IGNORE INTO binary_cycle_claims')) {
        const key = args[0].toISOString();
        if (state.claims.has(key)) return [{ affectedRows: 0 }];
        state.claims.add(key); return [{ affectedRows: 1 }];
      }
      if (sql.includes('DELETE FROM binary_cycle_claims')) return [{ affectedRows: 1 }];
      if (sql.includes("result IS NULL AND setup IS NOT NULL")) return [pending];
      if (sql.startsWith('UPDATE binary_signals SET result')) {
        state.settledUpdates.push(args); return [{ affectedRows: 1 }];
      }
      if (sql.includes('INSERT IGNORE INTO binary_signals')) {
        if (state.signals.some(r => r[0] === args[0] && +r[5] === +args[5]))
          return [{ affectedRows: 0, insertId: 0 }];
        state.signals.push(args); return [{ affectedRows: 1, insertId: state.signals.length }];
      }
      if (sql.includes('telegram_chat_id')) return [[{ telegram_chat_id: 42 }]];
      if (sql.includes('notified=0')) return [[]];
      if (sql.includes('UPDATE binary_signals SET notified')) return [{ affectedRows: 1 }];
      if (sql.includes('INSERT INTO binary_automation_runs')) {
        state.runs.unshift({ source: args[0], ran_at: new Date(B * 1000 + 5000),
          stored_count: args[1], settled_count: args[2], waiting_count: args[3], summary: args[5] });
        return [{ affectedRows: 1 }];
      }
      if (sql.includes('FROM binary_automation_runs')) return [state.runs.slice(0, 1)];
      if (sql.includes('setup IS NOT NULL AND result IS NOT NULL')) return [settled];
      if (sql.includes('FROM binary_signals WHERE setup IS NOT NULL')) return [history];
      return [{ affectedRows: 1 }];
    },
  };
  return pool;
}
const coinbase = map => async url => {
  const product = String(url).match(/products\/([A-Z-]+)\//)[1];
  const candles = map[product] || quiet();
  return { ok: true, json: async () =>
    candles.map(c => [c.time, c.low, c.high, c.open, c.close, c.volume]).reverse() };
};

test('cycle waits for the boundary, settles exactly, stores at most two, sends Telegram', async () => {
  let clock = B * 1000 - 49000; // scheduler ping at :x4:11
  const slept = [];
  const expiryCandle = { time: B - 60, open: 94, close: 94, high: 95, low: 93, volume: 1 };
  const pool = fakePool({ pending: [
    { id: 7, asset: 'BTC/USD', direction: 'CALL', entry_price: '93', expires_at: new Date(B * 1000) },
    { id: 8, asset: 'SOL/USD', direction: 'PUT', entry_price: '100', expires_at: new Date((B - 20000) * 1000) },
  ] });
  // BTC's boundary candle (close 94) also settles the previous trade;
  // SOL's expiry candle is absent, so that trade must stay pending.
  const fetcher = coinbase({ 'BTC-USD': series(-1), 'ETH-USD': series(-1, 12, 0.4),
    'SOL-USD': series(-1, 12, 0.3), 'XRP-USD': quiet() });
  const sent = [];
  const result = await runBinaryCycle(pool, { fetcher, now: () => clock,
    sleep: async ms => { slept.push(ms); clock += ms; },
    telegram: { send: async (id, text) => sent.push(text) }, source: 'trigger' });
  assert.ok(slept[0] >= 49000, 'waited for the boundary instead of signalling early');
  assert.equal(result.boundaryAt, new Date(B * 1000).toISOString());
  assert.equal(result.settledCount, 1);
  assert.deepEqual(pool.state.settledUpdates[0].slice(0, 1), ['won']);
  assert.ok(result.stored.length <= 2 && result.stored.length >= 1, JSON.stringify(result.stored));
  for (const s of result.stored) {
    assert.equal(s.entryAt, new Date(B * 1000).toISOString());
    assert.equal(s.expiresAt, new Date((B + 300) * 1000).toISOString());
    assert.equal(s.probability, 0.59);
    assert.ok(s.entryDelaySeconds <= 10);
  }
  assert.equal(sent.length, result.stored.length);
  assert.match(sent[0], /Fade extremes/);
  assert.match(sent[0], /Calibrated probability: <b>59%<\/b>/);
  assert.match(sent[0], /Entry: <b>.*\d{2}:\d{2} WAT<\/b> · Expiry:/);
  assert.doesNotMatch(sent[0], /% confidence/);
});

test('a cycle that arrives mid-window settles but never signals', async () => {
  const pool = fakePool();
  const result = await runBinaryCycle(pool, { fetcher: coinbase({ 'BTC-USD': series(-1) }),
    now: () => B * 1000 + 100000, sleep: async () => {}, source: 'sync' });
  assert.equal(result.stored.length, 0);
  assert.match(result.waiting[0].reason, /mid-window/);
});

test('throttled trigger dedupes by boundary across early and late pings', async () => {
  let clock = B * 1000 - 49000;
  const pool = fakePool();
  const opts = { fetcher: coinbase({ 'BTC-USD': series(-1) }), now: () => clock,
    sleep: async ms => { clock += ms; }, telegram: { send: async () => {} } };
  const first = await runThrottledBinaryCycle(pool, opts);
  assert.equal(first.ran, true);
  clock = B * 1000 + 30000;
  const second = await runThrottledBinaryCycle(pool, opts);
  assert.equal(second.ran, false);
  assert.equal(second.deduped, true);
  assert.equal(second.boundaryAt, first.boundaryAt);
  const app = express();
  app.use('/api/binary', binaryCycleRouter({ pool, ...opts }));
  const res = await request(app).get('/api/binary/cycle').expect(200);
  assert.equal(res.body.setup, 'rsi-fade-expanding-vol');
  assert.ok(!('history' in res.body), 'summary only, no user data');
});

test('page polls read only, and show live record plus backtest honesty', async () => {
  const settled = [
    { asset: 'BTC/USD', direction: 'CALL', result: 'won', setup: 'rsi-fade-expanding-vol' },
    { asset: 'BTC/USD', direction: 'PUT', result: 'lost', setup: 'rsi-fade-expanding-vol' },
    { asset: 'SOL/USD', direction: 'CALL', result: 'won', setup: 'rsi-fade-expanding-vol' },
  ];
  const pool = fakePool({ settled, runs: [{ source: 'trigger', ran_at: new Date(B * 1000),
    stored_count: 0, settled_count: 1, waiting_count: 4,
    summary: JSON.stringify({ boundaryAt: new Date(B * 1000).toISOString(), stored: [], waiting: [],
      assets: [{ pair: 'BTC/USD', kind: 'crypto', price: 100, rsi: 52, volRatio: 1, signal: null, reason: 'NO TRADE — RSI 52' }] }) }] });
  const app = express();
  app.use(binaryRouter({ pool, now: () => B * 1000 + 60000 }));
  for (let i = 0; i < 3; i++) {
    const res = await request(app).get('/signals').expect(200);
    assert.equal(res.body.setup.calibratedProbability, 0.59);
    assert.equal(res.body.live.overall.n, 3);
    assert.equal(res.body.live.byAsset['BTC/USD'].n, 2);
    assert.match(res.body.honesty.target8020, /80\.0% on 15 trades/);
    assert.match(res.body.honesty.otc, /unknown/);
    assert.ok(!('adaptation' in res.body), 'last-10 adaptive gate is gone');
    assert.ok(!('minConfidence' in res.body));
  }
  assert.deepEqual(pool.state.writes, [], 'polls must not write signals, runs or settlements');
  const state = await readBinaryState(pool, { now: () => B * 1000 });
  assert.equal(state.droppedAssets.length, 5);
});

test('telegram message escapes dynamic text and carries calibrated numbers', () => {
  const text = formatBinarySignalMessage({ pair: 'BTC/USD', price: 94,
    signal: { direction: 'PUT', setupName: 'Fade extremes', probability: 0.59,
      reasons: ['RSI 99 >= 75 & ATR14/ATR60 = 3.3 (> 1.2) <b>no</b>'] },
    entryAt: new Date(B * 1000), expiresAt: new Date((B + 300) * 1000), delaySeconds: 4 });
  assert.doesNotMatch(text, /<b>no<\/b>/);
  assert.match(text, /&gt;/);
  assert.match(text, /59%/);
});

test('last-10 performance is display maths only', () => {
  const perf = performance([
    { asset: 'BTC/USD', direction: 'CALL', result: 'won' },
    { asset: 'ETH/USD', direction: 'PUT', result: 'lost' },
  ], 10);
  assert.equal(perf.winRate, 50);
  assert.equal(evaluateAsset('BTC/USD', quiet(), B).signal, null);
});

test('2026-12-18 Lagos reset deletes only that day, once, and starts counting afresh', async () => {
  assert.equal(BINARY_DAY_RESET.windowStartUtc, '2026-12-17 23:00:00.000');
  assert.equal(BINARY_DAY_RESET.windowEndUtc, '2026-12-18 23:00:00.000');
  // created_at is stored in UTC: 22:59:59.999Z on the 17th is still
  // 2026-12-17 in Lagos; 23:00:00Z on the 18th is already the 19th there.
  let rows = [
    { id: 1, created_at: '2026-12-17 22:59:59.999' },
    { id: 2, created_at: '2026-12-17 23:00:00.000' },
    { id: 3, created_at: '2026-12-18 07:30:00.000' },
    { id: 4, created_at: '2026-12-18 22:59:59.999' },
    { id: 5, created_at: '2026-12-18 23:00:00.000' },
  ];
  let marker = null;
  const inWindow = r => r.created_at >= BINARY_DAY_RESET.windowStartUtc
    && r.created_at < BINARY_DAY_RESET.windowEndUtc;
  const db = {
    async query() { return [[]]; },
    async execute(sql, args) {
      if (sql.includes('FROM binary_signal_resets')) return [marker ? [marker] : []];
      if (sql.startsWith('INSERT IGNORE INTO binary_signal_resets')) {
        if (marker) return [{ affectedRows: 0 }];
        marker = { lagos_date: args[1], deleted_count: 0,
          remaining_today_count: 0, reset_at: args[4] };
        return [{ affectedRows: 1 }];
      }
      if (sql.startsWith('SELECT COUNT(*)')) return [[{ n: rows.filter(inWindow).length }]];
      if (sql.startsWith('DELETE FROM binary_signals')) {
        const before = rows.length;
        rows = rows.filter(r => !inWindow(r));
        return [{ affectedRows: before - rows.length }];
      }
      if (sql.startsWith('UPDATE binary_signal_resets')) {
        marker.deleted_count = args[0]; marker.remaining_today_count = args[1];
        return [{ affectedRows: 1 }];
      }
      throw new Error('unexpected SQL: ' + sql);
    },
  };
  const now = () => Date.parse('2026-12-18T07:55:00.000Z');
  const first = await ensureBinaryDayReset(db, { now });
  assert.equal(first.deletedCount, 3);
  assert.equal(first.remainingTodayCount, 0);
  assert.equal(first.resetAt, '2026-12-18T07:55:00.000Z');
  assert.deepEqual(rows.map(r => r.id), [1, 5], 'other days retained');
  // A prediction made after the reset (same Lagos day) must survive a
  // second run: the marker makes the reset exactly-once.
  rows.push({ id: 6, created_at: '2026-12-18 08:00:00.000' });
  const second = await ensureBinaryDayReset(db, { now });
  assert.equal(second.deletedCount, 3);
  assert.deepEqual(rows.map(r => r.id), [1, 5, 6]);
});


