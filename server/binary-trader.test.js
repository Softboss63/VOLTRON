import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import request from 'supertest';
import { evaluateAsset, rsi, binaryRouter, performance, MIN_SIGNAL_CONFIDENCE } from './binary-trader.js';
import { formatBinarySignalMessage } from './telegram.js';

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
const climb = walk(1);
const fall = walk(-1);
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

test('no signal below 75% confidence: weaker setups are NO TRADE', () => {
  assert.equal(MIN_SIGNAL_CONFIDENCE, 75);
  // 25-step climb scored net 4.6 = 71% and used to emit a CALL.
  const weak = evaluateAsset('BTC/USD', candles(walk(1, 25)));
  assert.equal(weak.signal, null);
  assert.match(weak.reason, /NO TRADE/);
  assert.match(weak.reason, /below the 75% minimum/);
  const weakDown = evaluateAsset('ETH/USD', candles(walk(-1, 25)));
  assert.equal(weakDown.signal, null);
  assert.match(weakDown.reason, /NO TRADE/);
  // Strong setups still fire, at or above the floor, both directions.
  for (const [pair, series] of [['BTC/USD', climb], ['ETH/USD', fall]]) {
    const strong = evaluateAsset(pair, candles(series));
    assert.ok(strong.signal, pair);
    assert.ok(strong.signal.confidence >= 75, `${pair} ${strong.signal.confidence}`);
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
  assert.equal(first.body.minConfidence, 75);
  assert.equal(first.body.assets.find(a => a.pair === 'BTC/USD').signal.direction, 'CALL');
  assert.ok(first.body.assets.every(a => !a.signal || a.signal.confidence >= 75));
  assert.ok(rows.every(r => r[3] >= 75), 'stored signals respect the floor');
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

test('telegram binary message carries direction, expiry and risk note', () => {
  const text = formatBinarySignalMessage({
    pair: 'BTC/USD', price: 45684.65,
    signal: { direction: 'PUT', confidence: 100, reasons: ['Downtrend'] },
    expiresAt: new Date('2026-12-17T17:00:00Z'),
  });
  assert.match(text, /BTC\/USD.*PUT/);
  assert.match(text, /5 minutes/);
  assert.match(text, /lose the full stake/);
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
