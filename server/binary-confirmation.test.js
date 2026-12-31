import test from 'node:test';
import assert from 'node:assert/strict';
import { confirmationReading } from './binary-confirmation.js';
import { replayForexTechniqueSwitch } from './binary-adaptation.js';
import { FOREX_CANDLE_MINUTES, FOREX_EXPIRY_MINUTES,
  FOREX_EVALUATION_CADENCE_MINUTES } from './binary-forex.js';

const candle = (i, close, spread = 0.2) => ({ time: i * 60,
  open: close - 0.05, high: close + spread, low: close - spread, close });

test('Franklin primary forex timing is 1 minute reading, every minute evaluation, 5 minute expiry', () => {
  assert.equal(FOREX_CANDLE_MINUTES, 1);
  assert.equal(FOREX_EVALUATION_CADENCE_MINUTES, 1);
  assert.equal(FOREX_EXPIRY_MINUTES, 5);
});

test('confirmation zones allow imperfect swings and expose invalidation', () => {
  const candles = Array.from({ length: 90 }, (_, i) =>
    candle(i, 100 + i * 0.08 + Math.sin(i / 3) * 0.7));
  const reading = confirmationReading(candles, 0.5);
  assert.ok(['up', 'down', 'mixed'].includes(reading.dominant));
  assert.ok(reading.supportZone.high > reading.supportZone.low);
  assert.ok(reading.resistanceZone.high > reading.resistanceZone.low);
  assert.ok(reading.score >= 0 && reading.score <= 100);
  if (reading.direction) assert.ok(Number.isFinite(reading.invalidation));
});

test('technique switch shadow keeps frequency and does not gate Telegram', () => {
  const base = Date.parse('2026-12-31T08:00:00Z');
  const rows = [
    ['GBP/USD', 'CALL', 'lost', 1, 0], ['USD/JPY', 'PUT', 'lost', 3, 5],
    ['GBP/USD', 'CALL', 'lost', 3, 10], ['EUR/GBP', 'CALL', 'won', 2, 15],
    ['USD/JPY', 'CALL', 'won', 1, 20],
  ].map(([asset, direction, result, tier, atMin], i) => ({ id: i,
    asset, direction, result, tier, delivered: 1, rollover: 0,
    window_start: new Date(base + atMin * 60000).toISOString(),
    expires_at: new Date(base + (atMin + 5) * 60000).toISOString() }));
  const replay = replayForexTechniqueSwitch(rows);
  assert.equal(replay.state, 'shadow');
  assert.match(replay.note, /does not gate Telegram/);
  assert.ok(replay.adapted.sample >= 2);
});
