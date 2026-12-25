import test from 'node:test';
import assert from 'node:assert/strict';
import { analyzeChart, swingPoints, clusterLevels, marketStructure,
  limitChartPerWindow, runChartShadow, readChartState,
  CHART_SETUP } from './binary-chart.js';

const BOUNDARY = 1800000000; // divisible by 300
// 180 candles ending at the boundary, gently oscillating so swings and
// levels form, with a final push into a repeated resistance.
function candles({ push = 0 } = {}) {
  const rows = [];
  for (let i = 0; i < 180; i++) {
    const wave = Math.sin(i / 6) * 2;
    const close = 100 + wave + (i > 170 ? push * (i - 170) / 9 : 0);
    rows.push({ time: BOUNDARY - (180 - i) * 60, open: close,
      high: close + 0.4, low: close - 0.4, close, volume: 10 });
  }
  return rows;
}

test('swing points are confirmed fractals, never the last two candles', () => {
  const rows = candles();
  const { highs, lows } = swingPoints(rows);
  assert.ok(highs.length > 3 && lows.length > 3);
  assert.ok(highs.every(s => s.index < rows.length - 2));
  assert.ok(lows.every(s => s.index < rows.length - 2));
});

test('levels cluster within 0.25 ATR and count touches', () => {
  const levels = clusterLevels([
    { index: 10, price: 102 }, { index: 40, price: 102.1 },
    { index: 80, price: 102.05 }, { index: 90, price: 110 }], 1, 179);
  assert.equal(levels[0].touches, 3);
  assert.equal(levels[0].minutesAgo, 99);
  assert.equal(levels[1].touches, 1);
});

test('market structure names the sequence and flags breaks honestly', () => {
  const swings = { highs: [{ price: 105 }, { price: 107 }],
    lows: [{ price: 95 }, { price: 97 }] };
  const up = marketStructure(swings, 106);
  assert.equal(up.sequence, 'HH/HL');
  assert.equal(up.bias, 'up');
  assert.equal(up.bos, null);
  const broken = marketStructure(swings, 96);
  assert.equal(broken.bos, 'down');
  assert.equal(broken.choch, true);
});

test('analyzeChart returns a full reading and an honest no-trade reason', () => {
  const { reading, signal, reason } = analyzeChart(candles(), BOUNDARY);
  assert.ok(reading);
  assert.ok(reading.swingHighs > 0);
  assert.ok(reading.resistance || reading.support);
  assert.ok(reading.structure.sequence);
  assert.ok(Number.isFinite(reading.bollinger.percentB));
  assert.ok(Number.isFinite(reading.vwapDeviationAtr));
  assert.ok(['trend', 'range', 'transitional'].includes(reading.classification));
  if (!signal) assert.match(reason, /level|RSI|volatility/i);
});

test('analyzeChart refuses stale, gapped and degenerate series', () => {
  assert.equal(analyzeChart(candles(), BOUNDARY + 300).reading, null);
  const flat = candles().map(c => ({ ...c, open: 100, high: 100, low: 100, close: 100 }));
  assert.match(analyzeChart(flat, BOUNDARY).reason, /degenerate/i);
  assert.equal(analyzeChart(candles().slice(0, 50), BOUNDARY).reading, null);
  assert.equal(analyzeChart(candles(), BOUNDARY + 60).reading, null);
});

test('correlation cap keeps the two nearest levels', () => {
  const mk = (pair, d) => ({ pair, reason: null,
    signal: { direction: 'PUT', levelKind: 'resistance', distanceAtr: d } });
  const out = limitChartPerWindow([mk('A', 0.2), mk('B', 0.05), mk('C', 0.1)]);
  assert.equal(out.filter(a => a.signal).length, 2);
  assert.equal(out.find(a => a.pair === 'A').signal, null);
  assert.match(out.find(a => a.pair === 'A').reason, /only 2 are counted/);
});

// Minimal fake pool: records queries, answers the shapes the layer reads.
function fakePool() {
  const queries = [];
  return { queries,
    async query(sql) { queries.push(sql); return [[]]; },
    async execute(sql, params) {
      queries.push(sql);
      if (/FROM binary_chart_state/.test(sql)) return [[]];
      if (/FROM binary_chart_signals/.test(sql) && /result IS NULL AND expires_at/.test(sql)) return [[]];
      if (/COUNT\(\*\)/.test(sql)) return [[{ n: 0 }]];
      if (/FROM binary_chart_signals/.test(sql)) return [[]];
      if (/INSERT IGNORE INTO binary_chart_signals/.test(sql))
        return [{ affectedRows: 1, insertId: 1 }];
      return [{ affectedRows: 1 }];
    } };
}

test('runChartShadow logs a verdict per asset and never throws on DB failure', async () => {
  const pool = fakePool();
  const assets = [{ pair: 'BTC/USD' }, { pair: 'ETH/USD' }];
  const candlesByPair = new Map([['BTC/USD', candles()], ['ETH/USD', []]]);
  const result = await runChartShadow(pool,
    { assets, candlesByPair, target: BOUNDARY * 1000, now: () => BOUNDARY * 1000 });
  assert.equal(result.state, 'checked');
  assert.equal(result.verdicts.length, 2);
  assert.match(result.verdicts[1].reason, /feed unavailable/i);
  assert.ok(pool.queries.some(q => /binary_chart_state/.test(q)));

  const broken = { async query() { throw new Error('db down'); },
    async execute() { throw new Error('db down'); } };
  const failed = await runChartShadow(broken,
    { assets, candlesByPair, target: BOUNDARY * 1000 });
  assert.equal(failed.state, 'error');
  assert.match(failed.error, /live signals are unaffected/);
});

test('readChartState exposes promotion bar and no session fields', async () => {
  const state = await readChartState(fakePool(), { now: () => BOUNDARY * 1000 });
  assert.equal(state.setup, CHART_SETUP.id);
  assert.equal(state.promotion.needed, 200);
  assert.equal(state.promotion.breakEven, 55.6);
  assert.equal(state.state, 'awaiting-first-boundary');
  assert.ok(!JSON.stringify(state).match(/session/i));
});
