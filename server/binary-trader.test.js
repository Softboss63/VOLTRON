import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import request from 'supertest';
import { evaluateAsset, rsi, binaryRouter } from './binary-trader.js';
import { formatBinarySignalMessage } from './telegram.js';

const candles = closes => closes.map((close, i) => ({ time: i * 60, close }));
// Gentle, steady climb: trend up, positive momentum, RSI strong but not extreme.
const steps = [0.08, -0.05, 0.07, 0.02, -0.04, 0.09, -0.03, 0.06];
const walk = direction => { let p = 100; return Array.from({ length: 80 }, (_, i) => p += direction * steps[i % steps.length]); };
const climb = walk(1);
const fall = walk(-1);
const flat = Array.from({ length: 80 }, () => 100);

test('binary engine only signals when trend, momentum and RSI agree', () => {
  const up = evaluateAsset('BTC/USD', candles(climb));
  assert.equal(up.signal?.direction, 'CALL');
  assert.ok(up.signal.confidence >= 65);
  assert.equal(up.signal.reasons.length, 3);
  const down = evaluateAsset('ETH/USD', candles(fall));
  assert.equal(down.signal?.direction, 'PUT');
  const sideways = evaluateAsset('SOL/USD', candles(flat));
  assert.equal(sideways.signal, null);
  assert.match(sideways.reason, /no signal/i);
  assert.equal(evaluateAsset('XRP/USD', candles([1, 2, 3])).signal, null);
  assert.ok(rsi(climb) > 50);
});

test('new signal is stored once per window and dropped in Telegram', async () => {
  const rows = [], sent = [];
  const pool = {
    async query() { return [[]]; },
    async execute(sql, args) {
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
        indicators: { quote: [{ close: closes }] } }] } }) };
    }
    const closes = url.includes('BTC') ? climb : flat;
    const body = closes.map((close, i) => [i * 60, close, close, close, close, 1]).reverse();
    return { ok: true, json: async () => body };
  };
  const app = express();
  app.use(binaryRouter({ pool, fetcher: coinbase,
    telegram: { send: async (chatId, text) => sent.push({ chatId, text }) } }));
  const first = await request(app).get('/signals').expect(200);
  assert.deepEqual(first.body.platforms, ['Pocket Option', 'Binomo']);
  assert.equal(first.body.assets.find(a => a.pair === 'BTC/USD').signal.direction, 'CALL');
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
