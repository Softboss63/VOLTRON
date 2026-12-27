import test from 'node:test';
import assert from 'node:assert/strict';
import { deriveAdaptationState, protectionGate, replayAdaptation,
  learningSummary, settlementDiagnostics, ADAPTATION } from './binary-adaptation.js';

const T0 = Date.parse('2026-12-26T10:00:00Z');
let id = 0;
const row = (result, { asset = 'BTC/USD', direction = 'CALL', tier = 1,
  setup = 'fade-1m-t1', atMin = 0 } = {}) => ({
  id: ++id, asset, direction, result, tier, setup,
  window_start: new Date(T0 + atMin * 60000).toISOString(),
  expires_at: new Date(T0 + (atMin + 1) * 60000).toISOString(),
  rsi: 20, vol_ratio: 1.5, regime: 'range',
  entry_price: 100, exit_price: result === 'won' ? 101 : 99,
});

test('two consecutive delivered losses trigger protection; a draw breaks the chain', () => {
  id = 0;
  const one = deriveAdaptationState([row('lost', { atMin: 0 })], T0 + 3600000);
  assert.equal(one.mode, 'normal');
  assert.equal(one.consecutiveDeliveredLosses, 1);

  id = 0;
  const drawn = deriveAdaptationState([
    row('lost', { atMin: 0 }), row('draw', { atMin: 5 }), row('lost', { atMin: 10 }),
  ], T0 + 3600000);
  assert.equal(drawn.mode, 'normal', 'a draw is not a loss and breaks the chain');
  assert.equal(drawn.consecutiveDeliveredLosses, 1);

  id = 0;
  const two = deriveAdaptationState([
    row('lost', { atMin: 0, asset: 'BTC/USD', direction: 'CALL' }),
    row('lost', { atMin: 5, asset: 'ETH/USD', direction: 'PUT' }),
  ], T0 + 3600000);
  assert.equal(two.mode, 'protection');
  assert.deepEqual(two.cooldownCombos.sort(), ['BTC/USD|CALL', 'ETH/USD|PUT']);
  assert.match(two.exitCondition, /First delivered win/);
  assert.ok(two.activeEpisode.ageSeconds > 0);
});

test('exit on first delivered win in protection; draw does not exit', () => {
  id = 0;
  const rows = [row('lost', { atMin: 0 }), row('lost', { atMin: 5 }),
    row('draw', { atMin: 10 }), row('lost', { atMin: 15 })];
  const still = deriveAdaptationState(rows, T0 + 3600000);
  assert.equal(still.mode, 'protection');
  assert.deepEqual(still.activeEpisode.protectionDelivered,
    { won: 0, lost: 1, draws: 1 });
  const exited = deriveAdaptationState(
    [...rows, row('won', { atMin: 20 })], T0 + 3600000);
  assert.equal(exited.mode, 'normal');
  assert.equal(exited.episodes.at(-1).exitReason, 'delivered-win');
});

test('time cap exits protection and old losses cannot re-trigger alone', () => {
  id = 0;
  const rows = [row('lost', { atMin: 0 }), row('lost', { atMin: 5 })];
  const capped = deriveAdaptationState(rows, T0 + 7 * 3600000);
  assert.equal(capped.mode, 'normal');
  assert.equal(capped.episodes.at(-1).exitReason, 'time-cap');
  // A delivered loss after the cap starts a fresh chain of one.
  const fresh = deriveAdaptationState(
    [...rows, row('lost', { atMin: 7 * 60 })], T0 + 8 * 3600000);
  assert.equal(fresh.mode, 'normal');
  assert.equal(fresh.consecutiveDeliveredLosses, 1);
});

test('protection gate: Strong only, cooldown, max one, BOS, vol sanity, fail closed', () => {
  const state = { mode: 'protection', cooldownCombos: ['BTC/USD|CALL'] };
  const reading = bos => ({ structure: { bos, choch: false } });
  const sig = (tier, direction = 'CALL') =>
    ({ tier, tierName: tier === 1 ? 'Strong' : 'Standard', direction });
  assert.equal(protectionGate({ pair: 'ETH/USD', signal: sig(1),
    volRatio: 1.5, chartReading: reading(null), state }).allowed, true);
  assert.equal(protectionGate({ pair: 'ETH/USD', signal: sig(2),
    volRatio: 1.5, chartReading: reading(null), state }).allowed, false,
    'Standard shadow-logs in protection');
  assert.equal(protectionGate({ pair: 'BTC/USD', signal: sig(1),
    volRatio: 1.5, chartReading: reading(null), state }).allowed, false,
    'trigger combo cooled down');
  assert.equal(protectionGate({ pair: 'ETH/USD', signal: sig(1),
    volRatio: 1.5, chartReading: reading('down'), state }).allowed, true,
    'plain opposing BOS is logged, not gated — replay showed it silences fades');
  assert.equal(protectionGate({ pair: 'ETH/USD', signal: sig(1),
    volRatio: 1.5, chartReading: { structure: { bos: 'down', choch: true } },
    state }).allowed, false, 'opposing change of character blocks a CALL');
  assert.equal(protectionGate({ pair: 'ETH/USD', signal: sig(1, 'PUT'),
    volRatio: 1.5, chartReading: reading('down'), state }).allowed, true,
    'BOS with the direction does not block');
  assert.equal(protectionGate({ pair: 'ETH/USD', signal: sig(1),
    volRatio: 9, chartReading: reading(null), state }).allowed, false);
  assert.equal(protectionGate({ pair: 'ETH/USD', signal: sig(1),
    volRatio: 1.5, chartReading: null, state }).allowed, false,
    'no chart reading fails closed');
  assert.equal(protectionGate({ pair: 'ETH/USD', signal: sig(1),
    volRatio: 1.5, chartReading: reading(null), state,
    alreadyDeliveredThisBoundary: 1 }).allowed, false);
  assert.equal(protectionGate({ pair: 'ETH/USD', signal: sig(3),
    volRatio: 1.5, chartReading: null,
    state: { mode: 'normal', cooldownCombos: [] } }).allowed, true,
    'normal mode is untouched');
});

test('replay: protection cuts chains and weaker-tier losses, frequency cost stated', () => {
  id = 0;
  const rows = [
    row('lost', { atMin: 0, tier: 3, setup: 'fade-1m-t3' }),
    row('lost', { atMin: 5, tier: 2, setup: 'fade-1m-t2', asset: 'ETH/USD' }),
    row('lost', { atMin: 10, tier: 3, setup: 'fade-1m-t3', asset: 'SOL/USD' }),
    row('lost', { atMin: 15, tier: 3, setup: 'fade-1m-t3', asset: 'XRP/USD' }),
    row('won', { atMin: 20, tier: 1, asset: 'SOL/USD' }),
    row('won', { atMin: 25, tier: 3, setup: 'fade-1m-t3' }),
  ];
  const { baseline, adapted, frequencyCost } = replayAdaptation(rows);
  assert.equal(baseline.maxChain, 4);
  assert.equal(adapted.maxChain, 2, 'chain cannot continue unchanged');
  assert.equal(adapted.episodes, 1);
  assert.ok(adapted.units > baseline.units);
  assert.ok(frequencyCost > 0);
});

test('learning summary shrinks small samples toward baseline', () => {
  id = 0;
  const rows = [row('won'), row('won', { atMin: 5 }),
    ...Array.from({ length: 8 }, (_, i) => row(i < 6 ? 'won' : 'lost',
      { atMin: 10 + i * 5, tier: 3, setup: 'fade-1m-t3' }))];
  const summary = learningSummary(rows);
  assert.equal(summary.byTier['fade-1m-t1'].n, 2);
  assert.ok(summary.byTier['fade-1m-t1'].shrunkWinRate < 100,
    'shrunk toward baseline, not the raw small-sample rate alone');
  assert.equal(summary.byTier['fade-1m-t1'].evidence, 'too small to judge');
});

test('settlement diagnostics surface a mismatch as a defect', () => {
  id = 0;
  const rows = [row('lost'), row('lost', { atMin: 5 })];
  const ok = settlementDiagnostics(rows,
    r => ({ result: r.result, exit: r.exit_price }));
  assert.equal(ok.defect, false);
  const bad = settlementDiagnostics(rows,
    () => ({ result: 'won', exit: 101 }));
  assert.equal(bad.defect, true);
  assert.match(bad.summary, /surfaced/);
  assert.equal(ADAPTATION.triggerLosses, 2);
});


test('same-boundary batch: trigger at boundary end, batch win does not exit', () => {
  id = 0;
  const batch = [row('lost', { atMin: 0 }), row('lost', { atMin: 0, asset: 'ETH/USD' }),
    row('won', { atMin: 0, asset: 'SOL/USD' })];
  // Simultaneous results have no order: two losses in one batch
  // trigger even with a same-batch win, regardless of asset order.
  assert.equal(deriveAdaptationState(batch, T0 + 3600000).mode, 'protection');
  assert.equal(deriveAdaptationState(
    [row('lost', { atMin: 0 }), row('won', { atMin: 0, asset: 'ETH/USD' })],
    T0 + 3600000).consecutiveDeliveredLosses, 1);
  const twoLossBatch = deriveAdaptationState(batch.slice(0, 2), T0 + 3600000);
  assert.equal(twoLossBatch.mode, 'protection');
  assert.equal(twoLossBatch.activeEpisode.protectionDelivered.won, 0);
});
