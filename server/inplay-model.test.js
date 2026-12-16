import { test } from 'node:test';
import assert from 'node:assert/strict';
import { predictInPlay } from './inplay-model.js';

const now = Date.parse('2026-12-02T20:00:00Z');
const snapshot = {
  fixture: {
    id: 'espn:soccer:1', sport: 'soccer', home: 'Home', away: 'Away',
    homeId: '1', awayId: '2',
    state: 'in', status: "65'", clock: "65'", period: 2, regulationComplete: true,
    homeScore: 2, awayScore: 1, kickoff: '2026-12-02T18:45:00Z',
  },
  fetchedAt: new Date(now).toISOString(),
  stats: { home: {}, away: {} },
  warnings: [],
};

test('live soccer forecasts include the current score and mark observed events as settled', () => {
  const result = predictInPlay(snapshot, null, now);
  assert.equal(result.state, 'ready');
  assert.equal(result.scenarios.length, 3);
  assert.ok(result.scenarios.every(({ home, away }) => home >= 2 && away >= 1));
  assert.equal(result.markets.find(market => market.id.endsWith(':btts')).settled, true);
  assert.ok(result.markets.every(({ probability }) => Number.isFinite(probability) && probability >= 0 && probability <= 100));
  assert.ok(Math.abs(Object.values(result.outcomes).reduce((sum, probability) => sum + probability, 0) - 100) < 1e-8);
  assert.equal(result.outcomes.draw, result.markets.find(market => market.category === 'draw').probability);
});

test('stale snapshots and finished matches never publish live markets', () => {
  const finished = { ...snapshot, fixture: { ...snapshot.fixture, state: 'post' } };
  for (const result of [predictInPlay(snapshot, null, now + 91000), predictInPlay(finished, null, now)]) {
    assert.equal(result.state, 'unavailable');
    assert.deepEqual(result.markets, []);
    assert.deepEqual(result.scenarios, []);
  }
});

test('in-play baselines exclude forecasts generated at kickoff or later', () => {
  const prematch = { state: 'ready', expectedScores: { home: 5, away: 1 } };
  const fallback = predictInPlay(snapshot, null, now);
  const tooLate = predictInPlay(snapshot, { ...prematch, generatedAt: snapshot.fixture.kickoff }, now);
  const saved = predictInPlay(snapshot, { ...prematch, generatedAt: '2026-12-02T18:00:00Z' }, now);
  assert.deepEqual(tooLate.expectedRemaining, fallback.expectedRemaining);
  assert.ok(saved.expectedRemaining.home > fallback.expectedRemaining.home);
});

test('attacking pressure and cards affect remaining goals while identified bench cards do not', () => {
  const base = predictInPlay(snapshot, null, now);
  const pressured = predictInPlay({ ...snapshot,
    stats: { home: { shotsOnTarget: 8, shots: 15, possession: 64, corners: 8 }, away: {} },
  }, null, now);
  assert.ok(pressured.expectedRemaining.home > base.expectedRemaining.home);

  const cards = { ...snapshot, stats: { home: { redCards: 1 }, away: {} } };
  const red = { id: 'red', kind: 'red-card', teamId: '1', playerId: '21' };
  const sentOff = predictInPlay({ ...cards, events: [red] }, null, now);
  const bench = predictInPlay({ ...cards, events: [{ ...red, offField: true }] }, null, now);
  assert.ok(sentOff.expectedRemaining.home < base.expectedRemaining.home);
  assert.ok(sentOff.expectedRemaining.away > base.expectedRemaining.away);
  assert.deepEqual(bench.expectedRemaining, base.expectedRemaining);

  const caution = { id: 'yellow', kind: 'yellow-card', teamId: '1', playerId: '21' };
  const cautioned = predictInPlay({ ...snapshot, events: [caution] }, null, now);
  assert.ok(cautioned.expectedRemaining.away > base.expectedRemaining.away);
});

test('injury stoppages leave the forecast alone and a confirmed scorer exit reduces expected goals', () => {
  const scorer = { id: 'goal', kind: 'goal', teamId: '1', playerId: '21', player: 'A. Forward', minute: "20'" };
  const before = predictInPlay({ ...snapshot, events: [scorer] }, null, now);
  const stoppage = predictInPlay({ ...snapshot, events: [scorer], injuries: [{ detail: 'Injury delay' }] }, null, now);
  assert.deepEqual(stoppage.expectedRemaining, before.expectedRemaining);
  const substitute = { id: 'sub', kind: 'substitution', teamId: '1', replacedId: '21', replaced: 'A. Forward' };
  const afterSubstitution = predictInPlay({ ...snapshot, events: [scorer, substitute] }, null, now);
  const afterInjury = predictInPlay({ ...snapshot, events: [scorer, { ...substitute, injuryRelated: true }] }, null, now);
  assert.ok(afterInjury.expectedRemaining.home < afterSubstitution.expectedRemaining.home);
  assert.ok(afterSubstitution.expectedRemaining.home < before.expectedRemaining.home);
  assert.equal(afterInjury.expectedRemaining.away, before.expectedRemaining.away);
  assert.ok(afterInjury.factors.some(factor => factor.includes('A. Forward (scorer) — injury substitution')));
});
