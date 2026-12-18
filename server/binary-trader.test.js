import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import request from 'supertest';
import { evaluateAsset, rsi, binaryRouter, performance, MIN_SIGNAL_CONFIDENCE,
  adaptiveQuality, applyAdaptiveGate, TARGET_WIN_RATE,
  ensureBinaryDayReset, BINARY_DAY_RESET, runBinaryCycle, latestBinaryAutomation,
  runThrottledBinaryCycle, binaryCycleRouter } from './binary-trader.js';
import { formatBinarySignalMessage } from './telegram.js';
import { assessTradeGates } from './binary-analysis.js';

const candles = closes => closes.map((close, i) => {
  const open = i ? closes[i - 1] : close;
  return { time: i * 60, open, close, volume: 10,
    high: Math.max(open, close) + 0.02, low: Math.min(open, close) - 0.02 };
});
// Gentle, steady climb: trend up, positive momentum, RSI strong but not extreme.
const walk = (direction, count = 40) => {
  let p = 100; const out = [];
  const base = [0.05, -0.06, 0.04, -0.03, 0.06, -0.05, 0.02, -0.03];
  for (let i = 0; i < 80; i++) out.push(p += base[i % 8]);
  const steps = [0.09, -0.04, 0.08, 0.03, -0.03, 0.10, -0.02, 0.07];
  for (let i = 0; i < count; i++) out.push(p += direction * steps[i % 8]);
  return out;
};
// A trend alone no longer emits: the strong fixtures finish with three
// confirming closes, which pair with the trend-continuation strategy.
const extend = (series, direction, steps) => {
  let p = series.at(-1); return [...series, ...steps.map(x => p += direction * x)];
};
const climb = extend(walk(1), 1, [0.05, 0.06, 0.07]);
const fall = extend(walk(-1), -1, [0.05, 0.06, 0.07]);
const flat = Array.from({ length: 120 }, () => 100);

test('analysis scores both sides: trend, structure, candles, levels', () => {
  const up = evaluateAsset('BTC/USD', candles(climb));
  assert.equal(up.signal?.direction, 'CALL');
  assert.ok(up.signal.reasons.length >= 3);
  assert.ok(up.score.bullish > up.score.bearish);
  const down = evaluateAsset('ETH/USD', candles(fall));
  assert.equal(down.signal?.direction, 'PUT');
  assert.ok(down.score.bearish > down.score.bullish);
  assert.equal(evaluateAsset('SOL/USD', candles(flat)).signal, null);
  assert.equal(evaluateAsset('XRP/USD', candles([1, 2, 3])).signal, null);
  assert.ok(rsi(climb) > 50);
  assert.ok('support' in up && 'resistance' in up && 'pattern' in up);
});

test('no signal below 70% confidence: weaker setups are NO TRADE', () => {
  assert.equal(MIN_SIGNAL_CONFIDENCE, 70);
  // 20-step climb scores 68%: below the revised 70% floor, NO TRADE.
  const weak = evaluateAsset('BTC/USD', candles(walk(1, 20)));
  assert.equal(weak.signal, null);
  assert.match(weak.reason, /NO TRADE/);
  assert.match(weak.reason, /below the 70% minimum/);
  const weakDown = evaluateAsset('ETH/USD', candles(walk(-1, 20)));
  assert.equal(weakDown.signal, null);
  assert.match(weakDown.reason, /NO TRADE/);
  // 71% now clears the floor, but the strategy gates still apply: this
  // setup has no pattern paired with a strategy, so it stays NO TRADE
  // and no longer cites the confidence minimum.
  const gated = evaluateAsset('BTC/USD', candles(walk(1, 25)));
  assert.equal(gated.signal, null);
  assert.match(gated.reason, /no directional candlestick pattern/);
  assert.doesNotMatch(gated.reason, /below the 70% minimum/);
  // Strong setups still fire, at or above the floor, both directions.
  for (const [pair, series] of [['BTC/USD', climb], ['ETH/USD', fall]]) {
    const strong = evaluateAsset(pair, candles(series));
    assert.ok(strong.signal, pair);
    assert.ok(strong.signal.confidence >= 70, `${pair} ${strong.signal.confidence}`);
  }
  assert.match(evaluateAsset('SOL/USD', candles(flat)).reason, /NO TRADE/);
});

test('overbought rejection scores bearish even inside an uptrend', () => {
  // Strong climb, then a sharp rejection candle at the top.
  const closes = [...walk(1)];
  const series = candles(closes);
  const top = closes.at(-1);
  series.push({ time: 9999, open: top, close: top - 0.25, high: top + 0.3, low: top - 0.27, volume: 20 });
  const result = evaluateAsset('BTC/USD', series);
  assert.ok(result.score.bearish > 0, JSON.stringify(result.score));
  assert.ok(!result.signal || result.signal.against.length > 0);
});

test('new signal is stored once per window and dropped in Telegram', async () => {
  const rows = [], sent = [];
  const pool = {
    async query() { return [[]]; },
    async execute(sql, args) {
      if (sql.includes('result IS NOT NULL')) return [[
        { asset: 'BTC/USD', direction: 'CALL', result: 'won' },
        { asset: 'ETH/USD', direction: 'PUT', result: 'lost' },
      ]];
      if (sql.includes('FROM binary_signals') && sql.includes('result IS NULL')) return [[]];
      if (sql.startsWith('INSERT IGNORE INTO binary_signals')) {
        if (rows.some(r => r[0] === args[0])) return [{ affectedRows: 0, insertId: 0 }];
        rows.push(args); return [{ affectedRows: 1, insertId: rows.length }];
      }
      if (sql.includes('telegram_chat_id')) return [[{ telegram_chat_id: 42 }]];
      if (sql.includes('notified=0')) return [[]];
      if (sql.includes('ORDER BY created_at DESC')) return [rows.map(r => ({
        asset: r[0], direction: r[1], entry_price: r[2], exit_price: null,
        confidence: r[3], reasons: r[4], created_at: new Date(), expires_at: r[6], result: null }))];
      return [{ affectedRows: 1 }];
    },
  };
  const coinbase = async url => {
    if (String(url).includes('yahoo')) {
      const closes = flat;
      return { ok: true, json: async () => ({ chart: { result: [{
        timestamp: closes.map((_, i) => i * 60),
        indicators: { quote: [{ close: closes, open: closes, high: closes, low: closes, volume: closes.map(() => 1) }] } }] } }) };
    }
    const closes = url.includes('BTC') ? climb : flat;
    const body = candles(closes).map(c => [c.time, c.low, c.high, c.open, c.close, 10]).reverse();
    return { ok: true, json: async () => body };
  };
  const app = express();
  app.use(binaryRouter({ pool, fetcher: coinbase,
    telegram: { send: async (chatId, text) => sent.push({ chatId, text }) } }));
  const first = await request(app).get('/signals').expect(200);
  assert.deepEqual(first.body.platforms, ['Pocket Option', 'Binomo']);
  assert.equal(first.body.minConfidence, 70);
  assert.equal(first.body.adaptation.targetWinRate, 90);
  assert.ok(first.body.effectiveMinConfidence >= 70);
  assert.ok(Array.isArray(first.body.last10Predictions));
  assert.ok(first.body.last10Predictions.length <= 10);
  assert.equal(first.body.assets.find(a => a.pair === 'BTC/USD').signal.direction, 'CALL');
  assert.ok(first.body.assets.every(a => !a.signal || a.signal.confidence >= 70));
  assert.ok(rows.every(r => r[3] >= 70), 'stored signals respect the floor');
  assert.match(first.body.disclaimer, /not financial advice/);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(sent.length, 1);
  assert.equal(sent[0].chatId, 42);
  assert.match(sent[0].text, /Binary Expert Trader/);
  assert.match(sent[0].text, /BTC\/USD.*CALL/);
  // Same 5-minute window: no duplicate signal, no second Telegram drop.
  await request(app).get('/signals').expect(200);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(rows.length, 1);
  assert.equal(sent.length, 1);
});

test('adaptive gate tightens below 90% last-10 win rate, relaxes at target, never below 70', () => {
  const settled = (won, lost, asset = 'BTC/USD', direction = 'CALL') => [
    ...Array.from({ length: won }, () => ({ asset, direction, result: 'won' })),
    ...Array.from({ length: lost }, () => ({ asset, direction, result: 'lost' })),
  ];
  assert.equal(TARGET_WIN_RATE, 90);
  // Collecting: too little evidence.
  let gate = adaptiveQuality(settled(2, 1));
  assert.equal(gate.mode, 'collecting');
  assert.equal(gate.effectiveMinConfidence, 70);
  // At target: relaxed to floor.
  gate = adaptiveQuality(settled(9, 1));
  assert.equal(gate.mode, 'relaxed');
  assert.equal(gate.effectiveMinConfidence, 70);
  // 80% -> 75% floor; 50% -> 88% cap; penalties for losing asset/direction.
  gate = adaptiveQuality(settled(8, 2));
  assert.equal(gate.mode, 'tightened');
  assert.equal(gate.effectiveMinConfidence, 75);
  assert.equal(gate.maxAgainst, 2);
  const bad = adaptiveQuality([
    ...settled(2, 3, 'ETH/USD', 'PUT'), ...settled(3, 2, 'BTC/USD', 'CALL')]);
  assert.equal(bad.last10WinRate, 50);
  assert.equal(bad.effectiveMinConfidence, 88);
  assert.equal(bad.maxAgainst, 1);
  assert.equal(bad.assetPenalties['ETH/USD'], 3);
  // Gate blocks a 72% signal when tightened to 75, and conflict-heavy ones.
  const asset = { pair: 'BTC/USD', signal: { direction: 'CALL', confidence: 72, against: [] } };
  applyAdaptiveGate(asset, adaptiveQuality(settled(8, 2)));
  assert.equal(asset.signal, null);
  assert.match(asset.reason, /adaptive minimum/);
  const conflicted = { pair: 'SOL/USD', signal: { direction: 'CALL', confidence: 90, against: ['a', 'b', 'c'] } };
  applyAdaptiveGate(conflicted, adaptiveQuality(settled(8, 2)));
  assert.equal(conflicted.signal, null);
  assert.match(conflicted.reason, /conflicting/);
  const clean = { pair: 'SOL/USD', signal: { direction: 'CALL', confidence: 85, against: ['a'] } };
  applyAdaptiveGate(clean, adaptiveQuality(settled(8, 2)));
  assert.ok(clean.signal);
  // Recovery relaxes back, floor never below 70 in any state.
  for (const s of [settled(10, 0), settled(0, 10), settled(5, 5), []])
    assert.ok(adaptiveQuality(s).effectiveMinConfidence >= 70);
});

test('telegram binary message carries direction, expiry and risk note', () => {
  const text = formatBinarySignalMessage({
    pair: 'BTC/USD', price: 45684.65,
    signal: { direction: 'PUT', confidence: 100,
      reasons: ['EMA 9 < 21 < 50 downtrend stack', 'RSI 40 & falling'] },
    expiresAt: new Date('2026-12-17T17:00:00Z'),
  });
  assert.match(text, /BTC\/USD.*PUT/);
  assert.match(text, /5 minutes/);
  assert.match(text, /lose the full stake/);
  // Regression 2026-12-18: raw "<" in EMA reasons made Telegram reject
  // every PUT drop with 400 can't-parse-entities (telegramSent: 0).
  assert.match(text, /EMA 9 &lt; 21 &lt; 50 downtrend stack/);
  assert.match(text, /RSI 40 &amp; falling/);
  assert.doesNotMatch(text, /EMA 9 </);
});

test('last-10 performance scores wins, losses, streak and splits', () => {
  const settled = [
    { asset: 'BTC/USD', direction: 'CALL', result: 'won' },
    { asset: 'BTC/USD', direction: 'CALL', result: 'won' },
    { asset: 'EUR/USD', direction: 'PUT', result: 'lost' },
    { asset: 'ETH/USD', direction: 'CALL', result: 'won' },
    { asset: 'EUR/USD', direction: 'PUT', result: 'lost' },
    { asset: 'XAU/USD', direction: 'PUT', result: 'won' },
    { asset: 'BTC/USD', direction: 'PUT', result: 'lost' },
    { asset: 'ETH/USD', direction: 'CALL', result: 'won' },
    { asset: 'SOL/USD', direction: 'CALL', result: 'won' },
    { asset: 'XRP/USD', direction: 'PUT', result: 'lost' },
    { asset: 'BTC/USD', direction: 'CALL', result: 'lost' }, // 11th, excluded
  ];
  const perf = performance(settled, 10);
  assert.equal(perf.trades, 10);
  assert.equal(perf.won, 6); assert.equal(perf.lost, 4);
  assert.equal(perf.winRate, 60);
  assert.equal(perf.streak, 2);
  assert.equal(perf.units, 0.8);
  assert.deepEqual(perf.sequence, ['L','W','W','L','W','L','W','L','W','W']);
  assert.equal(perf.byDirection.CALL.won, 5);
  assert.equal(perf.byAsset['EUR/USD'].lost, 2);
  assert.equal(performance([], 10).winRate, null);
});

test('gates: pattern without level/strategy match and wick breakout do not emit', () => {
  // The old engine emitted this climb at 77% on a bullish engulfing at the
  // top of the move. A reversal pattern away from support counts for nothing.
  const midMove = evaluateAsset('BTC/USD', candles(walk(1)));
  assert.equal(midMove.signal, null);
  assert.equal(midMove.gates.passed, false);
  assert.match(midMove.reason, /reversal patterns only count at a level/);
  const midFall = evaluateAsset('ETH/USD', candles(walk(-1)));
  assert.equal(midFall.signal, null);
  assert.match(midFall.reason, /bearish engulfing away from validated resistance/);
  // A wick through heavily touched resistance is not a breakout.
  const base = walk(1, 0);
  const series = candles(base);
  const top = Math.max(...series.map(c => c.high));
  series.push({ time: 9999, open: base.at(-1), close: top - 0.01,
    high: top + 0.25, low: base.at(-1) - 0.02, volume: 10 });
  const wick = evaluateAsset('BTC/USD', series);
  assert.equal(wick.signal, null);
  assert.equal(wick.gates.levels.wickThrough, true);
  assert.match(wick.reason, /wick through resistance.*not a breakout/);
  assert.match(wick.reason, /room to resistance/);
});

test('gates: unconfirmed direction waits and says what is missing', () => {
  const base = walk(1, 0);
  let p = base.at(-1);
  const forming = evaluateAsset('BTC/USD', candles([...base, p += 0.02, p += 0.02, p += 0.02]));
  assert.equal(forming.signal, null);
  assert.match(forming.reason, /NO TRADE · waiting/);
  assert.match(forming.reason, /direction confirmation: agreeing market structure/);
  assert.ok(forming.gates.confirmation.missing.length >= 1);
  // Unit check: EMA/momentum opposition each block a continuation setup.
  const ctx = { direction: 'CALL', atr: 1, opposing: null, roomATR: Infinity,
    behind: { price: 99, touches: 3 }, tightRange: false, wickThrough: false,
    confirmedBreak: false, atValidatedLevel: false, emaAligned: true,
    structureAligned: true, confirmingClose: true, macdOpposing: false,
    momentumOpposing: false, microBreak: true, momentumTurning: true,
    pattern: { name: 'bullish marubozu (full-body close)', direction: 'CALL', score: 1.5, kind: 'continuation' } };
  assert.equal(assessTradeGates(ctx).passed, true);
  assert.match(assessTradeGates({ ...ctx, emaAligned: false }).reason, /EMA alignment/);
  assert.match(assessTradeGates({ ...ctx, macdOpposing: true }).reason, /MACD to stop opposing/);
  assert.match(assessTradeGates({ ...ctx, tightRange: true }).reason, /tight range/);
  assert.match(assessTradeGates({ ...ctx, behind: null }).reason, /no validated support/);
  // Reversal at a level still needs its own confirmation.
  const reversal = { ...ctx, atValidatedLevel: true, emaAligned: false, structureAligned: false,
    pattern: { name: 'bullish engulfing', direction: 'CALL', score: 2, kind: 'reversal' } };
  assert.match(assessTradeGates(reversal).strategy, /support rejection.*bullish engulfing/);
  assert.equal(assessTradeGates({ ...reversal, microBreak: false, momentumTurning: false }).passed, false);
});

test('gates: validated level + confirmation + matched pattern emits; adaptive gate still applies', () => {
  const strong = evaluateAsset('BTC/USD', candles(climb));
  assert.equal(strong.gates.passed, true);
  assert.equal(strong.signal.direction, 'CALL');
  assert.ok(strong.signal.confidence >= 70);
  assert.match(strong.signal.strategy, /trend continuation \+ three bullish closes/);
  assert.match(strong.signal.reasons[0], /^Strategy: /);
  const down = evaluateAsset('ETH/USD', candles(fall));
  assert.equal(down.signal.direction, 'PUT');
  assert.match(down.signal.strategy, /trend continuation \+ three bearish closes/);
  // Real closes beyond a heavily touched level name the breakout strategy.
  const base = walk(1, 0);
  let p = base.at(-1);
  const breakout = evaluateAsset('BTC/USD', candles([...base, p += 0.15, p += 0.06, p += 0.07]));
  assert.equal(breakout.gates.levels.confirmedBreak, true);
  assert.match(breakout.signal.strategy, /confirmed breakout \(above 100\.08, \d+ touches, second close beyond\)/);
  assert.ok(breakout.signal.confidence >= 70);
  // The adaptive gate sits on top of all three: at a 70% last-10 win
  // rate the floor tightens to 80%, refusing this 77% gate-passing signal.
  const settled = [...Array.from({ length: 7 }, () => ({ asset: 'BTC/USD', direction: 'CALL', result: 'won' })),
    ...Array.from({ length: 3 }, () => ({ asset: 'ETH/USD', direction: 'PUT', result: 'lost' }))];
  applyAdaptiveGate(strong, adaptiveQuality(settled));
  assert.equal(strong.signal, null);
  assert.match(strong.reason, /adaptive minimum/);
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


test('automatic cycle settles expired, stores new prediction, awaits Telegram, records run', async () => {
  const rows = [], sent = [], updates = [], runs = [];
  const expiredAt = new Date(Date.now() - 60000);
  const pool = {
    async query() { return [[]]; },
    async execute(sql, args) {
      if (sql.includes('FROM binary_signal_resets')) return [[{
        lagos_date: '2026-12-18', deleted_count: 30, remaining_today_count: 0,
        reset_at: '2026-12-18 08:00:28.595' }]];
      if (sql.includes('result IS NOT NULL')) return [[
        { asset: 'BTC/USD', direction: 'CALL', result: 'won' }]];
      if (sql.includes('FROM binary_signals') && sql.includes('result IS NULL'))
        return [[{ id: 7, asset: 'BTC/USD', direction: 'CALL',
          entry_price: 100, expires_at: expiredAt }]];
      if (sql.startsWith('UPDATE binary_signals SET result=')) {
        updates.push(args); return [{ affectedRows: 1 }];
      }
      if (sql.startsWith('INSERT IGNORE INTO binary_signals')) {
        if (rows.some(r => r[0] === args[0])) return [{ affectedRows: 0, insertId: 0 }];
        rows.push(args); return [{ affectedRows: 1, insertId: rows.length }];
      }
      if (sql.includes('telegram_chat_id')) return [[{ telegram_chat_id: 42 }]];
      if (sql.startsWith('INSERT INTO binary_automation_runs')) {
        runs.push(args); return [{ affectedRows: 1 }];
      }
      if (sql.includes('FROM binary_automation_runs')) return [[{
        source: 'sync', ran_at: '2026-12-18 08:10:00.000', stored_count: 1,
        settled_count: 1, waiting_count: 8, effective_min_confidence: 70,
        summary: JSON.stringify({ stored: [{ pair: 'BTC/USD' }] }) }]];
      if (sql.includes('notified=0')) return [[]];
      if (sql.includes('ORDER BY created_at DESC')) return [rows.map(r => ({
        asset: r[0], direction: r[1], entry_price: r[2], exit_price: null,
        confidence: r[3], reasons: r[4], created_at: new Date(), expires_at: r[6], result: null }))];
      return [{ affectedRows: 1 }];
    },
  };
  const fetcher = async url => {
    if (String(url).includes('yahoo')) {
      return { ok: true, json: async () => ({ chart: { result: [{
        timestamp: flat.map((_, i) => i * 60),
        indicators: { quote: [{ close: flat, open: flat, high: flat, low: flat, volume: flat.map(() => 1) }] } }] } }) };
    }
    const closes = url.includes('BTC') ? climb : flat;
    const body = candles(closes).map(c => [c.time, c.low, c.high, c.open, c.close, 10]).reverse();
    return { ok: true, json: async () => body };
  };
  const telegram = { send: async (chatId, text) => sent.push({ chatId, text }) };
  const result = await runBinaryCycle(pool, { telegram, fetcher, source: 'sync' });
  // Expired prediction settled on the automatic path (exit above entry = won).
  assert.equal(result.automation.settledCount, 1);
  assert.equal(updates[0][0], 'won');
  // New qualifying prediction stored once, Telegram already sent on return
  // (awaited, so a one-shot sync cannot exit before delivery).
  assert.equal(result.automation.stored.length, 1);
  assert.equal(result.automation.stored[0].pair, 'BTC/USD');
  assert.ok(result.automation.stored[0].confidence >= 70);
  assert.equal(sent.length, 1);
  assert.equal(result.automation.stored[0].telegramSent, 1);
  // Non-qualifying assets are honestly waiting with reasons, not forced.
  assert.ok(result.automation.waiting.length >= 1);
  assert.ok(result.automation.waiting.every(w => /NO TRADE/.test(w.reason)));
  // Run recorded for health verification.
  assert.equal(runs.length, 1);
  assert.equal(runs[0][0], 'sync');
  const latest = await latestBinaryAutomation(pool);
  assert.equal(latest.storedCount, 1);
  assert.equal(latest.summary.stored[0].pair, 'BTC/USD');
  // Same window again: no duplicate prediction, no second Telegram drop.
  const again = await runBinaryCycle(pool, { telegram, fetcher, source: 'sync' });
  assert.equal(again.automation.stored.length, 0);
  assert.equal(rows.length, 1);
  assert.equal(sent.length, 1);
});

test('public cycle trigger runs once per 5-minute window and returns summary only', async () => {
  const claims = new Set(), runs = [];
  const pool = {
    async query() { return [[]]; },
    async execute(sql, args) {
      if (sql.startsWith('INSERT IGNORE INTO binary_cycle_claims')) {
        const key = new Date(args[0]).toISOString();
        if (claims.has(key)) return [{ affectedRows: 0 }];
        claims.add(key); return [{ affectedRows: 1 }];
      }
      if (sql.includes('FROM binary_signal_resets')) return [[{
        lagos_date: '2026-12-18', deleted_count: 30, remaining_today_count: 0,
        reset_at: '2026-12-18 08:00:28.595' }]];
      if (sql.includes('result IS NOT NULL')) return [[]];
      if (sql.includes('FROM binary_signals') && sql.includes('result IS NULL')) return [[]];
      if (sql.startsWith('INSERT INTO binary_automation_runs')) {
        runs.push(args); return [{ affectedRows: 1 }];
      }
      if (sql.includes('FROM binary_automation_runs')) return [[{
        source: 'trigger', ran_at: new Date().toISOString().replace('T', ' ').replace('Z', ''),
        stored_count: 0, settled_count: 0, waiting_count: 9,
        effective_min_confidence: 70,
        summary: JSON.stringify({ stored: [], waiting: [{ pair: 'BTC/USD', reason: 'NO TRADE — waiting.' }] }) }]];
      if (sql.includes('notified=0')) return [[]];
      if (sql.includes('ORDER BY created_at DESC')) return [[]];
      return [{ affectedRows: 1 }];
    },
  };
  const fetcher = async url => {
    if (String(url).includes('yahoo')) {
      return { ok: true, json: async () => ({ chart: { result: [{
        timestamp: flat.map((_, i) => i * 60),
        indicators: { quote: [{ close: flat, open: flat, high: flat, low: flat, volume: flat.map(() => 1) }] } }] } }) };
    }
    const body = candles(flat).map(c => [c.time, c.low, c.high, c.open, c.close, 10]).reverse();
    return { ok: true, json: async () => body };
  };
  const app = express();
  app.use('/api/binary', binaryCycleRouter({ pool, fetcher }));
  const first = await request(app).post('/api/binary/cycle').expect(200);
  assert.equal(first.body.ran, true);
  assert.equal(first.body.deduped, false);
  assert.equal(first.body.minConfidence, 70);
  assert.ok(first.body.stored.every(x => x.confidence >= 70));
  assert.equal(first.body.stored.length + first.body.waiting.length, 9);
  assert.ok(first.body.waiting.every(w => /NO TRADE/.test(w.reason)));
  // Summary only: no user data, history or asset grid leaks publicly.
  assert.equal(first.body.history, undefined);
  assert.equal(first.body.assets, undefined);
  assert.equal(runs.length, 1);
  assert.equal(runs[0][0], 'trigger');
  // Extra pings in the same window are deduped, however often they arrive.
  for (const method of ['get', 'post']) {
    const again = await request(app)[method]('/api/binary/cycle').expect(200);
    assert.equal(again.body.ran, false);
    assert.equal(again.body.deduped, true);
  }
  assert.equal(runs.length, 1, 'only one real cycle per window');
  // Health source includes trigger runs.
  const latest = await latestBinaryAutomation(pool);
  assert.equal(latest.source, 'trigger');
});


test('failed Telegram drop surfaces error and does not mark notified', async () => {
  const rows = [], notifiedUpdates = [];
  const pool = {
    async query() { return [[]]; },
    async execute(sql, args) {
      if (sql.includes('FROM binary_signal_resets')) return [[{
        lagos_date: '2026-12-18', deleted_count: 30, remaining_today_count: 0,
        reset_at: '2026-12-18 08:00:28.595' }]];
      if (sql.includes('result IS NOT NULL')) return [[]];
      if (sql.includes('notified=0')) return [[]];
      if (sql.includes('FROM binary_signals') && sql.includes('result IS NULL')) return [[]];
      if (sql.startsWith('INSERT IGNORE INTO binary_signals')) {
        if (rows.some(r => r[0] === args[0])) return [{ affectedRows: 0, insertId: 0 }];
        rows.push(args); return [{ affectedRows: 1, insertId: rows.length }];
      }
      if (sql.includes('telegram_chat_id')) return [[{ telegram_chat_id: 42 }]];
      if (sql.startsWith('UPDATE binary_signals SET notified=1')) {
        notifiedUpdates.push(args); return [{ affectedRows: 1 }];
      }
      if (sql.includes('notified=0')) return [[]];
      if (sql.includes('ORDER BY created_at DESC')) return [[]];
      return [{ affectedRows: 1 }];
    },
  };
  const fetcher = async url => {
    if (String(url).includes('yahoo')) {
      return { ok: true, json: async () => ({ chart: { result: [{
        timestamp: flat.map((_, i) => i * 60),
        indicators: { quote: [{ close: flat, open: flat, high: flat, low: flat, volume: flat.map(() => 1) }] } }] } }) };
    }
    const closes = url.includes('BTC') ? climb : flat;
    const body = candles(closes).map(c => [c.time, c.low, c.high, c.open, c.close, 10]).reverse();
    return { ok: true, json: async () => body };
  };
  const telegram = { send: async () => {
    throw Object.assign(new Error("Bad Request: can't parse entities"), { code: 400 });
  } };
  const result = await runBinaryCycle(pool, { telegram, fetcher, source: 'trigger' });
  assert.equal(result.automation.stored.length, 1);
  assert.equal(result.automation.stored[0].telegramSent, 0);
  assert.equal(result.automation.stored[0].telegramAttempted, 1);
  assert.equal(result.automation.stored[0].telegramErrors[0].code, 400);
  assert.match(result.automation.stored[0].telegramErrors[0].message, /parse entities/);
  assert.equal(notifiedUpdates.length, 0, 'failed drop must stay unnotified for retry');
});
