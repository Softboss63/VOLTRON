import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import request from 'supertest';
import { evaluateAsset, binaryRouter, performance, ensureBinaryDayReset,
  BINARY_DAY_RESET, runBinaryCycle, runThrottledBinaryCycle, binaryCycleRouter,
  cyclePlan, cycleTarget, fetchCandles, readBinaryState, binaryPublicStats, BINARY_ASSETS,
  EARLY_MS, EMISSION_CUTOFF_MS, DEFAULT_BINARY_SETTINGS } from './binary-trader.js';
import { analyzeFade, settleExact, limitPerWindow, tierForRsi, FADE_1M_TIERS,
  BREAK_EVEN, expectancyPerUnit } from './binary-analysis.js';
import { formatBinarySignalMessage } from './telegram.js';

const B = 1800000000; // a 5-minute boundary, epoch seconds
// 180 closed 1-minute candles ending at the boundary: quiet, then a move
// whose size picks the tier. Big wicks on the moving candles expand ATR
// without pushing RSI further, which is how a Tier 3 fixture exists at all.
function series(dir = -1, steps = 12, mag = 0.5, { boundary = B, wick = 0.01 } = {}) {
  let p = 100; const closes = [];
  for (let i = 0; i < 180 - steps; i++) closes.push(p += (i % 2 ? 0.02 : -0.02));
  for (let i = 0; i < steps; i++) closes.push(p += dir * mag);
  return closes.map((close, i) => {
    const open = i ? closes[i - 1] : close;
    const w = i >= 180 - steps ? wick : 0.01;
    return { time: boundary - 60 - (179 - i) * 60, open, close, volume: 10,
      high: Math.max(open, close) + w, low: Math.min(open, close) - w };
  });
}
const quiet = () => series(0, 0, 0);
const tier1 = () => series(-1, 12, 0.5);
const tier2 = () => series(-1, 1, 0.2);
const tier3 = () => series(-1, 1, 0.1, { wick: 0.1 });
const steadyFall = () => {
  let p = 100; const closes = [];
  for (let i = 0; i < 180; i++) closes.push(p -= 0.1);
  return closes.map((close, i) => { const open = i ? closes[i - 1] : close + 0.1;
    return { time: B - 60 - (179 - i) * 60, open, close, volume: 10,
      high: open + 0.01, low: close - 0.01 }; });
};
const extend = (candles, closes) => [...candles, ...closes.map((close, i) => {
  const open = i ? closes[i - 1] : candles.at(-1).close;
  return { time: candles.at(-1).time + 60 * (i + 1), open, close, volume: 10,
    high: Math.max(open, close) + 0.01, low: Math.min(open, close) - 0.01 };
})];

test('tiers: exact RSI bands, measured rates, below-break-even said plainly', () => {
  const band = r => tierForRsi(r) && [tierForRsi(r).tier, tierForRsi(r).direction];
  assert.deepEqual([0, 25, 26, 30, 31, 35].map(band),
    [[1, 'CALL'], [1, 'CALL'], [2, 'CALL'], [2, 'CALL'], [3, 'CALL'], [3, 'CALL']]);
  assert.deepEqual([65, 69, 70, 74, 75, 100].map(band),
    [[3, 'PUT'], [3, 'PUT'], [2, 'PUT'], [2, 'PUT'], [1, 'PUT'], [1, 'PUT']]);
  assert.equal(tierForRsi(36), null, 'RSI 36-40 measured 52.6% and never ships');
  assert.equal(tierForRsi(64), null);
  assert.deepEqual(FADE_1M_TIERS.map(t => [t.id, t.measured.winRate, t.measured.n,
    t.calibratedProbability, t.cumulativePerDay, t.cappedCumulativePerDay]), [
    ['fade-1m-t1', 57.6, 2116, 0.57, 18, 14],
    ['fade-1m-t2', 54.8, 2000, 0.54, 35, 27],
    ['fade-1m-t3', 54.4, 3110, 0.54, 61, 46],
  ]);
  assert.equal(Number((BREAK_EVEN * 100).toFixed(1)), 55.6);
  assert.ok(expectancyPerUnit(0.57) > 0 && expectancyPerUnit(0.54) < 0);

  const strong = analyzeFade(tier1(), B);
  assert.equal(strong.signal.tier, 1);
  assert.equal(strong.signal.direction, 'CALL');
  assert.equal(strong.signal.probability, 0.57);
  assert.equal(strong.signal.belowBreakEven, false);
  assert.match(strong.signal.reasons.join(' '), /57\.6% over 2,116/);
  const standard = analyzeFade(tier2(), B);
  assert.equal(standard.signal.tier, 2);
  assert.equal(standard.signal.belowBreakEven, true, '54.8% is below 55.6% too, not just Tier 3');
  assert.match(standard.signal.reasons.join(' '), /BELOW break-even/);
  const frequent = analyzeFade(tier3(), B);
  assert.equal(frequent.signal.tier, 3);
  assert.match(frequent.signal.reasons.join(' '), /54\.4% over 3,110/);
  // Both directions, because a one-directional engine looks canned.
  assert.equal(analyzeFade(series(1, 12, 0.5), B).signal.direction, 'PUT');
  assert.equal(analyzeFade(series(1, 1, 0.2), B).signal.tier, 2);
  assert.equal(analyzeFade(quiet(), B).signal, null);
  const steady = analyzeFade(steadyFall(), B);
  assert.equal(steady.signal, null, 'extreme RSI without expanding volatility was not the proven rule');
  assert.match(steady.reason, /volatility isn't expanding/);
});

test('regime classifier: trend both ways, swing/range, transitional — and it gates nothing', () => {
  assert.equal(analyzeFade(series(1, 12, 0.5), B).regime.label, 'Trend up');
  assert.equal(analyzeFade(tier1(), B).regime.label, 'Trend down');
  const range = analyzeFade(quiet(), B).regime;
  assert.equal(range.id, 'range');
  assert.equal(range.direction, 'sideways');
  assert.ok(range.er60 <= 0.15);
  const transitional = analyzeFade(tier2(), B).regime;
  assert.equal(transitional.kind, 'transitional');
  assert.equal(transitional.direction, 'down');
  assert.match(transitional.label, /leaning down/);
  // A fade inside a classified range still signals, and a fade against a
  // trend says that's what it is. Gating on regime didn't improve holdout.
  const inRange = analyzeFade(series(-1, 2, 0.1), B);
  assert.equal(inRange.regime.kind, 'range');
  assert.ok(inRange.signal, 'regime is a label, never a filter');
  assert.match(analyzeFade(tier1(), B).signal.reasons.join(' '), /fades the trend extension/);
  assert.match(inRange.signal.reasons.join(' '), /never gates/);
});

test('staleness, gaps, degenerate candles and forming candles never signal', () => {
  const stale = tier1().map(c => ({ ...c, time: c.time - 11 * 3600 }));
  assert.match(analyzeFade(stale, B).reason, /Stale data never signals/);
  const forming = [...tier1().slice(0, -1),
    { time: B, open: 94, close: 93, high: 94, low: 93, volume: 1 }];
  assert.equal(analyzeFade(forming, B).signal, null);
  const gappy = tier1().map((c, i) => i < 90 ? { ...c, time: c.time - 3600 } : c);
  assert.match(analyzeFade(gappy, B).reason, /gaps/);
  const flat = tier1().map(c => ({ ...c, open: c.close, high: c.close, low: c.close }));
  assert.match(analyzeFade(flat, B).reason, /degenerate/);
  assert.equal(analyzeFade(tier1(), B + 60).signal, null,
    'every-minute evaluation dilutes the rule below break-even; boundaries only');
  assert.deepEqual(BINARY_ASSETS.map(a => a.pair), ['BTC/USD', 'ETH/USD', 'SOL/USD', 'XRP/USD']);
});

test('correlation cap: two per window, best tier first, then extremity', () => {
  const asset = (pair, tier, extremity) => ({ pair, rsi: 50 - extremity,
    signal: { direction: 'CALL', tier, extremity } });
  const assets = [asset('BTC/USD', 3, 19), asset('ETH/USD', 1, 26),
    asset('SOL/USD', 2, 24), asset('XRP/USD', 1, 40)];
  limitPerWindow(assets);
  assert.deepEqual(assets.filter(a => a.signal).map(a => a.pair), ['ETH/USD', 'XRP/USD'],
    'a Strong signal never loses its slot to a Frequent one');
  assert.match(assets[0].reason, /best tier first/);
  const tied = [asset('BTC/USD', 2, 20), asset('ETH/USD', 2, 24), asset('SOL/USD', 2, 22)];
  limitPerWindow(tied);
  assert.deepEqual(tied.filter(a => a.signal).map(a => a.pair), ['ETH/USD', 'SOL/USD']);
});

test('settlement uses the candle closing 60s after entry, or stays pending', () => {
  const expiry = (B + 60) * 1000;
  const candles = [{ time: B, close: 95 }, { time: B + 60, close: 90 }];
  assert.deepEqual(settleExact(candles, { direction: 'CALL', entryPrice: 94, expiresAtMs: expiry }),
    { exit: 95, result: 'won' });
  assert.equal(settleExact([{ time: B + 60, close: 90 }, { time: B - 60, close: 94 }],
    { direction: 'CALL', entryPrice: 94, expiresAtMs: expiry }), null,
    'no covering-candle or latest-candle fabrication');
  assert.equal(settleExact([{ time: B, close: 3677.89990234375 }],
    { direction: 'CALL', entryPrice: '3677.89990234', expiresAtMs: expiry }).result, 'draw');
});

test('minute plan: 53s early waits, 15s late serves, later skips the boundary', () => {
  const boundary = B * 1000;
  assert.equal(EARLY_MS + 2000, 55000, 'the longest wait is 55s');
  assert.equal(EMISSION_CUTOFF_MS, 15000);
  assert.equal(cycleTarget(boundary - 53000), boundary);
  assert.equal(cycleTarget(boundary - 54000), null, 'too early to wait; the next minute covers it');
  assert.equal(cycleTarget(boundary + 15000), boundary);
  assert.equal(cycleTarget(boundary + 16000), null, 'past the cutoff, no signal that boundary');
  assert.equal(cyclePlan(boundary + 30000).kind, 'missed-boundary');
  assert.equal(cyclePlan(boundary + 120000).kind, 'mid-minute');
  assert.equal(cyclePlan(boundary + 120000).claimKey, boundary + 120000);
  assert.equal(cyclePlan(boundary - 10000).claimKey, boundary,
    'an early ping claims the boundary, not its own minute');
  assert.equal(cyclePlan(boundary + 30000).claimKey, boundary);
  // The early and late windows span 68s, so a scheduler firing every 60s
  // reaches every boundary whatever phase its clock sits at.
  for (let phase = 0; phase < 60; phase++) {
    const pings = [];
    for (let t = boundary - 300000 + phase * 1000; t <= boundary + 60000; t += 60000)
      pings.push(cyclePlan(t));
    const serving = pings.filter(p => p.target === boundary);
    assert.ok(serving.length >= 1, `phase +${phase}s must reach the boundary`);
    assert.ok(serving.every(p => p.claimKey === boundary),
      'when two pings reach it, the claim makes them one cycle');
  }
});

test('candles are fetched with an explicit range, never the stale default', async () => {
  let url;
  const candles = await fetchCandles('BTC-USD', async u => {
    url = String(u);
    return { ok: true, json: async () => [[B - 60, 93, 95, 94, 94.5, 10], [B - 120, 94, 96, 95, 94, 9]] };
  }, B * 1000 + 3000);
  assert.match(url, /start=.*&end=/);
  assert.deepEqual(candles.map(c => c.time), [B - 120, B - 60]);
});

// In-memory pool that records every write and honours the settings join,
// so "off means no Telegram" and "the page doesn't write" are assertions
// about the real queries, not about a stub that agrees with me.
function fakePool({ pending = [], history = [], settled = [], runs = [],
    settings = {}, chats = {}, notifiedPending = [] } = {}) {
  const state = { signals: [], runs, claims: new Set(), writes: [],
    settledUpdates: [], settings: new Map(Object.entries(settings)), chats };
  const pool = {
    state,
    async query() { return [[]]; },
    async execute(sql, args = []) {
      if (/^\s*(INSERT|UPDATE|DELETE)/.test(sql)) state.writes.push(sql.slice(0, 70));
      // MySQL rejects an INSERT whose column and value counts differ
      // (ER_WRONG_VALUE_COUNT_ON_ROW) — the fundamentals columns shipped
      // one placeholder short and every boundary signal died on it while
      // this fake happily stored the row. Count like the real server.
      const insert = sql.match(/INSERT(?: IGNORE)? INTO \w+\s*\(([^)]*)\)\s*VALUES\s*\(/);
      if (insert) {
        let depth = 1, values = 1, placeholders = 0;
        for (let i = insert.index + insert[0].length; i < sql.length && depth; i++) {
          if (sql[i] === '(') depth++;
          else if (sql[i] === ')') depth--;
          else if (depth === 1 && sql[i] === ',') values++;
          else if (sql[i] === '?') placeholders++;
        }
        const columns = insert[1].split(',').length;
        if (values !== columns || placeholders !== args.length)
          throw Object.assign(new Error(
            `Column count doesn't match value count: ${columns} columns, ${values} values, ${placeholders} placeholders, ${args.length} args`),
            { code: 'ER_WRONG_VALUE_COUNT_ON_ROW' });
      }
      if (sql.includes('FROM binary_signal_resets'))
        return [[{ lagos_date: '2026-12-18', deleted_count: 0, remaining_today_count: 0, reset_at: '2026-12-18 07:55:00.000' }]];
      if (sql.includes('INSERT IGNORE INTO binary_cycle_claims')) {
        const key = args[0].toISOString();
        if (state.claims.has(key)) return [{ affectedRows: 0 }];
        state.claims.add(key); return [{ affectedRows: 1 }];
      }
      if (sql.includes('DELETE FROM binary_cycle_claims')) return [{ affectedRows: 1 }];
      if (sql.includes('DELETE FROM binary_automation_runs')) return [{ affectedRows: 0 }];
      if (sql.includes('JOIN automation_settings'))
        return [[...state.settings.entries()]
          .filter(([id, s]) => Number(s.enabled) && state.chats[id] != null)
          .map(([id, s]) => ({ frequent_tier: s.frequent_tier, telegram_chat_id: state.chats[id] }))];
      if (sql.includes('COUNT(*) AS n FROM binary_trader_settings'))
        return [[{ n: [...state.settings.values()].filter(s => Number(s.enabled)).length }]];
      if (sql.includes('FROM binary_trader_settings WHERE account_id')) {
        const row = state.settings.get(args[0]);
        return [row ? [row] : []];
      }
      if (sql.includes('INSERT INTO binary_trader_settings')) {
        state.settings.set(args[0], { enabled: args[1], frequent_tier: args[2] });
        return [{ affectedRows: 1 }];
      }
      if (sql.includes('result IS NULL AND setup IS NOT NULL')) return [pending];
      if (sql.startsWith('UPDATE binary_signals SET result')) {
        state.settledUpdates.push(args); return [{ affectedRows: 1 }];
      }
      if (sql.includes('INSERT IGNORE INTO binary_signals')) {
        if (state.signals.some(r => r[0] === args[0] && +r[5] === +args[5]))
          return [{ affectedRows: 0, insertId: 0 }];
        state.signals.push(args); return [{ affectedRows: 1, insertId: state.signals.length }];
      }
      if (sql.includes('notified=0')) return [notifiedPending];
      if (sql.includes('UPDATE binary_signals SET notified')) return [{ affectedRows: 1 }];
      if (sql.includes('INSERT INTO binary_automation_runs')) {
        state.runs.unshift({ source: args[0], ran_at: new Date(),
          stored_count: args[1], settled_count: args[2], waiting_count: args[3], summary: args[5] });
        return [{ affectedRows: 1 }];
      }
      if (sql.includes('FROM binary_automation_runs')) return [state.runs.slice(0, 1)];
      if (sql.includes('shadow = 0')) return [settled.filter(r => !Number(r.shadow))];
      if (sql.includes('FROM binary_adaptation_events')) return [[]];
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
const noTelegram = { send: async () => { throw new Error('Telegram must not be touched while off'); } };

test('default off: the boundary shadow-logs tiered 1-minute signals and sends nothing', async () => {
  let clock = B * 1000 - 49000;
  const slept = [];
  const pool = fakePool({ chats: { u1: 42 }, pending: [
    { id: 7, asset: 'BTC/USD', direction: 'CALL', entry_price: '93', expires_at: new Date(B * 1000) },
    { id: 8, asset: 'SOL/USD', direction: 'PUT', entry_price: '100', expires_at: new Date((B - 20000) * 1000) },
  ] });
  const result = await runBinaryCycle(pool, {
    fetcher: coinbase({ 'BTC-USD': tier1(), 'ETH-USD': tier3() }),
    now: () => clock, sleep: async ms => { slept.push(ms); clock += ms; },
    telegram: noTelegram, source: 'trigger' });
  assert.ok(slept[0] >= 49000 && slept[0] <= 55000, 'waited for the boundary, inside the budget');
  assert.equal(result.enabledUsers, 0);
  assert.equal(result.settledCount, 1, 'the missing SOL expiry candle stays pending');
  assert.deepEqual(result.stored.map(s => [s.pair, s.tier, s.shadow, s.telegramSent]),
    [['BTC/USD', 1, true, 0], ['ETH/USD', 3, true, 0]]);
  for (const s of result.stored) {
    assert.equal(s.entryAt, new Date(B * 1000).toISOString());
    assert.equal(s.expiresAt, new Date((B + 60) * 1000).toISOString(), '1-minute expiry');
    assert.ok(s.regime && s.regimeLabel);
    assert.equal(s.telegramAttempted, 0);
  }
  assert.deepEqual(pool.state.signals.map(r => [r[7], r[12], r[15]]),
    [['fade-1m-t1', 1, 1], ['fade-1m-t3', 3, 1]], 'setup, tier and shadow stored');
  assert.equal(result.regimes.length, 4);
  assert.ok(result.regimes.every(r => r.regime?.label), 'every asset carries a regime');
});

test('on sends only to enabled linked chats, and the Frequent toggle gates Tier 3', async () => {
  const run = async settings => {
    let clock = B * 1000 - 5000;
    const sent = [];
    const pool = fakePool({ settings, chats: { u1: 42, u2: 43 } });
    const result = await runBinaryCycle(pool, {
      fetcher: coinbase({ 'BTC-USD': tier1(), 'ETH-USD': tier3() }),
      now: () => clock, sleep: async ms => { clock += ms; },
      telegram: { send: async (id, text) => sent.push([id, text]) }, source: 'trigger' });
    return { result, sent };
  };
  // u1 on without Frequent, u2 off but linked, u3 on but never linked.
  const careful = await run({ u1: { enabled: 1, frequent_tier: 0 },
    u2: { enabled: 0, frequent_tier: 1 }, u3: { enabled: 1, frequent_tier: 1 } });
  assert.deepEqual(careful.sent.map(s => s[0]), [42], 'only the enabled linked chat');
  assert.match(careful.sent[0][1], /Tier 1 Strong/);
  assert.match(careful.sent[0][1], /1 minute/);
  assert.equal(careful.result.stored[1].shadow, true,
    'Tier 3 with no eligible recipient is shadow, not sent and not dropped');

  const frequent = await run({ u1: { enabled: 1, frequent_tier: 1 } });
  assert.equal(frequent.sent.length, 2);
  assert.match(frequent.sent[1][1], /Tier 3 Frequent/);
  assert.match(frequent.sent[1][1], /below break-even at that payout/);
  assert.ok(frequent.result.stored.every(s => !s.shadow));
});

test('a ping past the cutoff gets regimes and settlement, never a stale signal', async () => {
  const candles = extend(tier1(), [95, 95.1, 95.2]);
  const pool = fakePool({ settings: { u1: { enabled: 1, frequent_tier: 1 } }, chats: { u1: 42 },
    pending: [{ id: 9, asset: 'BTC/USD', direction: 'CALL', entry_price: '94',
      expires_at: new Date((B + 60) * 1000) }] });
  const missed = await runBinaryCycle(pool, { fetcher: coinbase({ 'BTC-USD': candles }),
    now: () => B * 1000 + 30000, sleep: async () => {}, telegram: noTelegram });
  assert.equal(missed.stored.length, 0);
  assert.match(missed.waiting[0].reason, /past the 15s cutoff/);
  assert.match(missed.waiting[0].reason, /Next signal boundary/);
  assert.ok(missed.regimes[0].regime?.label, 'the regime still refreshes');

  const mid = await runBinaryCycle(pool, { fetcher: coinbase({ 'BTC-USD': candles }),
    now: () => B * 1000 + 130000, sleep: async () => {}, telegram: noTelegram });
  assert.equal(mid.stored.length, 0);
  assert.equal(mid.settledCount, 1, 'the mid-minute cycle settles the 1-minute trade exactly');
  assert.match(mid.waiting[0].reason, /mid-minute cycle/);
  assert.match(mid.waiting[0].reason, /dilutes the rule below break-even/);
});

test('one claim per minute, and the boundary minute cannot run twice', async () => {
  let clock = B * 1000 + 120000;
  const pool = fakePool();
  const opts = { fetcher: coinbase({}), now: () => clock,
    sleep: async ms => { clock += ms; }, telegram: noTelegram };
  assert.equal((await runThrottledBinaryCycle(pool, opts)).ran, true);
  clock = B * 1000 + 150000;
  const same = await runThrottledBinaryCycle(pool, opts);
  assert.equal(same.deduped, true);
  assert.equal(same.regimes.length, 4, 'a deduped minute returns the summary that ran');
  clock = B * 1000 + 180000;
  assert.equal((await runThrottledBinaryCycle(pool, opts)).ran, true, 'the next minute runs');

  let boundaryClock = B * 1000 - 49000;
  const boundaryPool = fakePool();
  const boundaryOpts = { fetcher: coinbase({ 'BTC-USD': tier1() }),
    now: () => boundaryClock, sleep: async ms => { boundaryClock += ms; },
    telegram: noTelegram };
  const first = await runThrottledBinaryCycle(boundaryPool, boundaryOpts);
  assert.equal(first.kind, 'boundary');
  assert.equal(first.stored.length, 1);
  assert.equal(first.enabledUsers, 0);
  boundaryClock = B * 1000 + 30000;
  const second = await runThrottledBinaryCycle(boundaryPool, boundaryOpts);
  assert.equal(second.deduped, true);
  assert.equal(second.boundaryAt, first.boundaryAt);
  const app = express();
  app.use('/api/binary', binaryCycleRouter({ pool: boundaryPool, ...boundaryOpts }));
  const res = await request(app).get('/api/binary/cycle').expect(200);
  assert.deepEqual(res.body.setups, ['fade-1m-t1', 'fade-1m-t2', 'fade-1m-t3']);
  assert.equal(res.body.expiryMinutes, 1);
  assert.ok(!('history' in res.body) && !JSON.stringify(res.body).includes('telegram_chat'),
    'summary only, no user data');
});

test('a failed drop retries only inside 15s and only while still switched on', async () => {
  const row = { id: 5, asset: 'BTC/USD', direction: 'CALL', entry_price: '94',
    confidence: 57, reasons: '[]', window_start: new Date(B * 1000),
    expires_at: new Date((B + 60) * 1000), setup: 'fade-1m-t1',
    calibrated_probability: '0.5700', tier: 1, regime: 'trend-down', regime_direction: 'down' };
  const run = async (settings, atMs) => {
    const sent = [];
    const pool = fakePool({ settings, chats: { u1: 42 }, notifiedPending: [row] });
    await runBinaryCycle(pool, { fetcher: coinbase({}), now: () => atMs,
      sleep: async () => {}, telegram: { send: async id => sent.push(id) } });
    return sent;
  };
  assert.deepEqual(await run({ u1: { enabled: 1, frequent_tier: 1 } }, B * 1000 + 10000), [42]);
  assert.deepEqual(await run({ u1: { enabled: 0, frequent_tier: 1 } }, B * 1000 + 10000), [],
    'turning the trader off stops retries too');
  assert.deepEqual(await run({ u1: { enabled: 1, frequent_tier: 1 } }, B * 1000 + 30000), [],
    'a 1-minute signal never gets a cross-minute retry');
});

test('settings: off by default, saved per account, partial patches keep the other switch', async () => {
  assert.deepEqual(DEFAULT_BINARY_SETTINGS, { enabled: false, frequentTier: true });
  const pool = fakePool();
  const app = express();
  app.use(express.json());
  app.use((req, res, next) => { req.user = { id: req.headers['x-user'] || 'u1' }; next(); });
  app.use(binaryRouter({ pool, now: () => B * 1000 }));
  const first = await request(app).get('/signals').expect(200);
  assert.deepEqual(first.body.settings, { enabled: false, frequentTier: true });
  assert.deepEqual(pool.state.writes, [], 'reading the default creates no row');
  const on = await request(app).put('/settings').send({ enabled: true }).expect(200);
  assert.deepEqual(on.body.settings, { enabled: true, frequentTier: true });
  const careful = await request(app).post('/settings').send({ frequentTier: false }).expect(200);
  assert.deepEqual(careful.body.settings, { enabled: true, frequentTier: false });
  const other = await request(app).get('/signals').set('x-user', 'u2').expect(200);
  assert.deepEqual(other.body.settings, { enabled: false, frequentTier: true },
    'one account turning it on never turns on another');
  await request(app).put('/settings').send({ enabled: 'yes' }).expect(400);
  await request(app).put('/settings').send({}).expect(400);
});

test('page polls read only; live stats are 1-minute tiers, 5-minute fade separate', async () => {
  const settled = [
    { asset: 'BTC/USD', direction: 'CALL', result: 'won', setup: 'fade-1m-t1', shadow: 1 },
    { asset: 'BTC/USD', direction: 'PUT', result: 'lost', setup: 'fade-1m-t3', shadow: 1 },
    { asset: 'SOL/USD', direction: 'CALL', result: 'won', setup: 'rsi-fade-expanding-vol', shadow: 0 },
  ];
  const history = [
    { asset: 'BTC/USD', direction: 'CALL', setup: 'fade-1m-t1', shadow: 1, regime: 'trend-down',
      window_start: new Date(B * 1000), expires_at: new Date((B + 60) * 1000), reasons: '[]', result: 'won' },
    { asset: 'SOL/USD', direction: 'CALL', setup: 'rsi-fade-expanding-vol', shadow: 0,
      window_start: new Date((B - 300) * 1000), expires_at: new Date(B * 1000), reasons: '[]', result: 'won' },
  ];
  const pool = fakePool({ settled, history, runs: [{ source: 'trigger', ran_at: new Date(B * 1000),
    stored_count: 0, settled_count: 1, waiting_count: 4,
    summary: JSON.stringify({ kind: 'mid-minute', minuteAt: new Date(B * 1000).toISOString(),
      boundaryAt: null, enabledUsers: 0, stored: [], waiting: [],
      assets: [{ pair: 'BTC/USD', kind: 'crypto', price: 100, rsi: 52, volRatio: 1, signal: null,
        regime: { id: 'range', kind: 'range', direction: 'sideways', label: 'Swing / range', er60: 0.05, emaSeparation: 0.1 },
        reason: 'NO TRADE — mid-minute' }] }) }] });
  const app = express();
  app.use((req, res, next) => { req.user = { id: 'u1' }; next(); });
  app.use(binaryRouter({ pool, now: () => B * 1000 + 60000 }));
  for (let i = 0; i < 3; i++) {
    const res = await request(app).get('/signals').expect(200);
    assert.equal(res.body.expiryMinutes, 1);
    assert.deepEqual(res.body.settings, { enabled: false, frequentTier: true });
    assert.equal(res.body.live.overall.n, 2, 'the 5-minute win must not flatter the 1-minute record');
    assert.equal(res.body.live.previous5m.n, 1);
    assert.equal(res.body.tiers[0].live.won, 1);
    assert.equal(res.body.tiers[2].live.lost, 1);
    assert.equal(res.body.tiers[2].belowBreakEven, true);
    assert.equal(res.body.history[0].shadow, true);
    assert.equal(res.body.history[0].tierName, 'Strong');
    assert.match(res.body.history[1].setupLabel, /excluded from live stats/);
    assert.match(res.body.honesty.trendPullback, /50\.3% in train and 49\.9%/);
    assert.match(res.body.honesty.rangeSwing, /49\.7%/);
    assert.match(res.body.honesty.combined, /592 signals a day/);
    assert.match(res.body.honesty.otc, /0\.1 ATR haircut takes Tier 1 from 57\.6% to 54\.8%/);
    assert.equal(res.body.assets[0].regime.label, 'Swing / range');
    assert.equal(res.body.adaptation.mode, 'normal',
      'two-loss adaptation state is visible, never silent');
    assert.match(res.body.adaptation.rule, /two consecutive settled delivered losses/i);
  }
  assert.deepEqual(pool.state.writes, [], 'polls must not write signals, runs or settings');
  assert.equal((await readBinaryState(pool, { now: () => B * 1000 })).droppedAssets.length, 5);
});

test('telegram message carries tier, regime and 1-minute expiry, with dynamic text escaped', () => {
  const text = formatBinarySignalMessage({ pair: 'BTC/USD', price: 94,
    signal: { direction: 'PUT', tier: 3, tierName: 'Frequent', probability: 0.54,
      measured: { winRate: 54.4, n: 3110 }, belowBreakEven: true,
      regimeLabel: 'Trend up', regimeDirection: 'up',
      reasons: ['RSI 67 >= 65 & ATR14/ATR60 = 3.3 (> 1.2) <b>no</b>'] },
    entryAt: new Date(B * 1000), expiresAt: new Date((B + 60) * 1000), delaySeconds: 4 });
  assert.doesNotMatch(text, /<b>no<\/b>/);
  assert.match(text, /&gt;/);
  assert.match(text, /Tier 3 Frequent/);
  assert.match(text, /Regime: <b>Trend up<\/b> \(up\)/);
  assert.match(text, /\(1 minute\)/);
  assert.match(text, /below break-even/);
  assert.match(text, /54\.4% over 3,110/);
  assert.doesNotMatch(text, /5 minutes|5-minute expiry/);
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
  rows.push({ id: 6, created_at: '2026-12-18 08:00:00.000' });
  const second = await ensureBinaryDayReset(db, { now });
  assert.equal(second.deletedCount, 3);
  assert.deepEqual(rows.map(r => r.id), [1, 5, 6]);
});

import { bucketCandle, subminuteReadings, confirmationFor, fetchTrades } from './binary-subminute.js';
test('15s/30s candles come from real trades, exact windows, no lookahead', async () => {
  const t = (sec, price, id) => ({ id, timeMs: sec * 1000, price, size: 1 });
  const trades = [t(B-40, 90, 1), t(B-29, 100, 2), t(B-20, 99, 3), t(B-14, 99, 4), t(B-1, 101, 5), t(B, 200, 6), t(B+5, 50, 7)];
  const r = subminuteReadings(trades, B);
  assert.equal(r.s15.open, 99); assert.equal(r.s15.close, 101); assert.equal(r.s15.trades, 2);
  assert.equal(r.s30.open, 100); assert.equal(r.s30.close, 101); assert.equal(r.s30.direction, 'up');
  assert.equal(confirmationFor(r, 'CALL').state, 'confirmed');
  assert.equal(confirmationFor(r, 'PUT').state, 'unconfirmed');
  assert.equal(bucketCandle([], B, 15), null, 'no trades is no data, never an invented flat candle');
  assert.equal(confirmationFor(subminuteReadings([], B), 'CALL').state, 'no-data');
  const partial = subminuteReadings([t(B-29,102,1), t(B-14,99,2), t(B-1,101,3)], B);
  assert.equal(confirmationFor(partial, 'CALL').state, 'partial');
  let url;
  const fetched = await fetchTrades('BTC-USD', async u => { url = String(u); return { ok:true, json: async () => [{trade_id:9,time:new Date((B-5)*1000).toISOString(),price:'101.5',size:'0.2',side:'buy'}] }; }, B);
  assert.match(url, /products\/BTC-USD\/trades\?limit=1000/);
  assert.equal(fetched[0].price, 101.5);
});

test('tier indicators: deep green, light green-yellow, yellow, with exact measured confidence', () => {
  assert.deepEqual(FADE_1M_TIERS.map(t => [t.name, t.indicator.colorName, t.indicator.fill, t.measured.winRate]),
    [['Strong','deep green','#14532d',57.6],['Standard','light green-yellow','#bef264',54.8],['Frequent','yellow','#fde047',54.4]]);
  for (const [fixture, tier, pct] of [[tier1(),1,57.6],[tier2(),2,54.8],[tier3(),3,54.4]]) {
    const s = analyzeFade(fixture, B).signal;
    assert.equal(s.tier, tier); assert.equal(s.confidencePercent, pct);
    assert.equal(s.indicator.fill, FADE_1M_TIERS[tier-1].indicator.fill);
    const text = formatBinarySignalMessage({ pair:'BTC/USD', price:94, signal:s,
      entryAt:new Date(B*1000), expiresAt:new Date((B+60)*1000), delaySeconds:2 });
    assert.ok(text.includes(s.indicator.emoji));
    assert.match(text, new RegExp(`Tier ${tier} ${s.tierName}.*${String(pct).replace('.','\\.')}% confidence`));
  }
  const perf = performance([{asset:'BTC/USD',direction:'CALL',result:'won',setup:'fade-1m-t2'}],10);
  assert.equal(perf.entries[0].indicator.colorName, 'light green-yellow');
  assert.equal(perf.entries[0].confidencePercent, 54.8);
  assert.equal(DEFAULT_BINARY_SETTINGS.frequentTier, true, 'all tiers in by default once on');
});

test('public stats aggregate tiers without account data', async () => {
  const row = (setup,result,shadow=0,confirmation='confirmed')=>({asset:'BTC/USD',direction:'CALL',result,setup,shadow,confirmation,expires_at:new Date('2026-12-20T00:00:00Z')});
  const pool=fakePool({settled:[
    row('fade-1m-t1','won'),row('fade-1m-t1','won',0,'partial'),row('fade-1m-t1','lost',1,'unconfirmed'),
    row('fade-1m-t2','lost',0,null),row('fade-1m-t3','won',1),row('fade-1m-t3','draw'),
    row('rsi-fade-expanding-vol','won')], pending:[{setup:'fade-1m-t1'}]});
  const s=await binaryPublicStats(pool,{now:()=>Date.parse('2026-12-20T06:00:00Z')});
  assert.deepEqual(s.overall,{won:3,lost:2,draws:1,n:5,winRate:60,aboveBreakEven:true,units:0.4});
  assert.equal(s.delivered.n,3); assert.equal(s.pending,1);
  assert.equal(s.tiers[0].name,'Strong'); assert.equal(s.tiers[0].live.winRate,66.7);
  assert.equal(s.byConfirmation['no-data'].n,1);
  assert.equal(s.previous5m.n,1); assert.equal(s.last10.trades,6);
  assert.equal(s.daily.days.length,8);
  assert.equal(s.daily.totals.cryptoDelivered.won,2);
  assert.equal(s.daily.totals.cryptoDelivered.profitFactor,1.6);
  assert.equal(s.daily.reconciliation.cryptoDelivered.allTime.won,s.delivered.won);
  assert.equal(JSON.stringify(s).includes('telegram'),false);
  const app=express(); app.use('/api/binary',binaryCycleRouter({pool}));
  const res=await request(app).get('/api/binary/stats');
  assert.equal(res.status,200); assert.equal(res.body.overall.winRate,60);
});

test('a missed-boundary ping still checks forex while crypto stays silent', async () => {
  // Scheduler ping 30s late (2026-12-22 root cause): crypto's 15s cutoff
  // correctly refuses a stale signal, but forex must still verdict that
  // boundary instead of dropping it silently.
  const boundary = Date.parse('2026-12-21T13:00:00Z') / 1000;
  const candles = extend(series(-1, 12, 0.5, { boundary }), [95, 95.1]);
  const td = symbol => ({ meta: { symbol }, status: 'ok',
    values: Array.from({ length: 200 }, (_, i) => ({
      datetime: new Date((boundary - 60 * (200 - i)) * 1000).toISOString()
        .slice(0, 19).replace('T', ' '),
      open: '1.34000', high: '1.34010', low: '1.33990', close: '1.34000' })) });
  let forexCalls = 0;
  const fetcher = async url => {
    if (String(url).includes('twelvedata')) { forexCalls++;
      const symbol = decodeURIComponent(String(url).match(/symbol=([^&]+)/)[1]);
      return { ok: true, status: 200, json: async () => td(symbol) }; }
    if (String(url).includes('coinbase'))
      return coinbase({ 'BTC-USD': candles })(url);
    throw new Error('fundamentals offline in test');
  };
  const pool = fakePool({ settings: { u1: { enabled: 1, frequent_tier: 1 } },
    chats: { u1: 42 } });
  const result = await runBinaryCycle(pool, { fetcher,
    now: () => boundary * 1000 + 30000, sleep: async () => {},
    telegram: noTelegram, forexApiKey: 'test-key' });
  assert.equal(result.stored.length, 0, 'crypto does not signal stale');
  assert.match(result.waiting[0].reason, /past the 15s cutoff/);
  assert.equal(forexCalls, 3, 'forex still polled all active pairs for the boundary');
  assert.equal(result.forex.boundaryAt, new Date(boundary * 1000).toISOString());
  assert.equal(result.forex.assets.length, 3);
  assert.equal(result.forex.feedHealth.boundariesChecked, 1);
});

test('an early ping returns after crypto; forex runs in the background', async () => {
  // 2026-12-22 timeouts: pings at 03:39/03:44/03:49 WAT (the minute
  // before a boundary) hung past the scheduler's 90s timeout because the
  // cycle awaited forex inline — up to 53s waiting for the boundary,
  // then until boundary+50s (retry +80s) for Twelve Data to publish.
  // With a background runner the response must return once crypto is
  // done, however long forex takes, and the verdict must still land.
  const boundary = Date.parse('2026-12-21T13:00:00Z') / 1000;
  const candles = extend(series(-1, 12, 0.5, { boundary }), [95, 95.1]);
  const td = symbol => ({ meta: { symbol }, status: 'ok',
    values: Array.from({ length: 200 }, (_, i) => ({
      datetime: new Date((boundary - 60 * (200 - i)) * 1000).toISOString()
        .slice(0, 19).replace('T', ' '),
      open: '1.34000', high: '1.34010', low: '1.33990', close: '1.34000' })) });
  let releaseForex;
  const forexGate = new Promise(resolve => { releaseForex = resolve; });
  let forexCalls = 0;
  const fetcher = async url => {
    if (String(url).includes('twelvedata')) { forexCalls++;
      await forexGate; // feed hangs: the cycle must not hang with it
      const symbol = decodeURIComponent(String(url).match(/symbol=([^&]+)/)[1]);
      return { ok: true, status: 200, json: async () => td(symbol) }; }
    if (String(url).includes('coinbase'))
      return coinbase({ 'BTC-USD': candles })(url);
    throw new Error('fundamentals offline in test');
  };
  const pool = fakePool({ settings: { u1: { enabled: 1, frequent_tier: 1 } },
    chats: { u1: 42 } });
  let backgroundWork = null;
  let clock = boundary * 1000 - 40000;
  const result = await runBinaryCycle(pool, { fetcher,
    now: () => clock, sleep: async ms => { clock += ms; },
    telegram: noTelegram, forexApiKey: 'test-key',
    background: work => { backgroundWork = work; } });
  assert.equal(result.forex.state, 'deferred',
    'response returns without waiting for the forex poll');
  assert.equal(result.forex.boundaryAt, new Date(boundary * 1000).toISOString());
  assert.ok(backgroundWork, 'forex work was handed to the background runner');
  releaseForex();
  const forex = await backgroundWork;
  assert.equal(forexCalls, 3, 'all active pairs still polled in the background');
  assert.equal(forex.assets.length, 3, 'the verdict still lands');
  assert.equal(forex.feedHealth.boundariesChecked, 1);
});


test('two delivered losses put the next boundary into protection: weaker tiers shadow-log', async () => {
  const settled = [0, 1].map(i => ({
    id: 100 + i, asset: i ? 'ETH/USD' : 'SOL/USD', direction: 'PUT',
    result: 'lost', setup: 'fade-1m-t3', tier: 3, shadow: 0, regime: 'range',
    rsi: 70, vol_ratio: 1.5, entry_price: 100, exit_price: 101,
    window_start: new Date((B - 600 + i * 300) * 1000),
    expires_at: new Date((B - 540 + i * 300) * 1000) }));
  let clock = B * 1000 - 5000;
  const sent = [];
  const pool = fakePool({ settled,
    settings: { u1: { enabled: 1, frequent_tier: 1 } }, chats: { u1: 42 } });
  const result = await runBinaryCycle(pool, {
    fetcher: coinbase({ 'BTC-USD': tier1(), 'ETH-USD': tier3() }),
    now: () => clock, sleep: async ms => { clock += ms; },
    telegram: { send: async (id, text) => sent.push([id, text]) },
    source: 'trigger' });
  assert.equal(result.adaptation.mode, 'protection');
  assert.deepEqual(result.adaptation.cooldownCombos.sort(),
    ['ETH/USD|PUT', 'SOL/USD|PUT']);
  const frequent = result.stored.find(x => x.tier === 3);
  assert.ok(frequent, 'Frequent signal is stored, not dropped');
  assert.equal(frequent.shadow, true, 'Frequent is not delivered in protection');
  assert.equal(frequent.telegramSent, 0);
  assert.ok(frequent.adaptationBlocked.length > 0, 'block reason is recorded');
  assert.ok(sent.length <= 1, 'at most one delivered signal in protection');
  assert.ok(pool.state.writes.some(w => w.includes('binary_adaptation_events')),
    'episode written to the learning ledger');
});

test('public stats adaptation counts delivered forex losses, not crypto alone', async () => {
  // Regression 2026-12-29: two delivered GBP/USD losses triggered (then
  // exited) protection in the cycle, but stats derived adaptation from
  // crypto rows only, so episodeCount never moved and the episode was
  // invisible to the hourly check.
  const base = fakePool({ settled: [] });
  const fxLoss = (id, atMin) => ({ id, asset: 'GBP/USD', direction: 'PUT',
    result: 'lost', setup: 'forex-fade-1m-t2', rsi: 70, vol_ratio: 1.5,
    window_start: new Date(B * 1000 + atMin * 60000),
    expires_at: new Date(B * 1000 + (atMin + 1) * 60000),
    entry_price: 1.34, exit_price: 1.341, entry_delay_seconds: 36 });
  const pool = { ...base, async execute(sql, args = []) {
    if (sql.includes('FROM binary_forex_signals') && sql.includes('delivered = 1'))
      return [[fxLoss(1, 0), fxLoss(2, 5)]];
    return base.execute(sql, args);
  } };
  const s = await binaryPublicStats(pool, { now: () => B * 1000 + 3600000 });
  assert.equal(s.adaptation.mode, 'protection');
  assert.equal(s.adaptation.episodeCount, 1);
  assert.deepEqual(s.adaptation.cooldownCombos, ['GBP/USD|PUT']);
});
