import test from 'node:test';
import assert from 'node:assert/strict';
import { basketballPrediction } from './basketball-model.js';

const fixture = { id: 'target', home: 'Home team', away: 'Away team', homeId: 'h', awayId: 'a',
  kickoff: '2025-02-01T12:00:00Z', leagueId: 'league', sport: 'basketball' };
const options = { asOf: '2025-02-02T00:00:00Z' };
function history() {
  return Array.from({ length: 30 }, (_, i) => ({ id: `g${i}`,
    homeId: i < 10 ? 'h' : 'other', awayId: i >= 10 && i < 20 ? 'a' : 'visitor',
    homeScore: 90 + i % 7, awayScore: 85 + i % 5,
    kickoff: new Date(Date.UTC(2025, 0, i + 1)).toISOString(),
    leagueId: 'league', sport: 'basketball', status: 'completed' }));
}

test('excludes future scores, exact cutoff, unfinished games and the fixture itself', () => {
  const games = history();
  const baseline = basketballPrediction(fixture, games, options);
  const extra = [
    { id: 'future', kickoff: '2025-02-03T00:00:00Z' },
    { id: 'cutoff', kickoff: fixture.kickoff },
    { id: fixture.id }, { id: 'pending', status: 'scheduled' },
    { id: 'wrong-league', leagueId: 'elsewhere' }, { id: 'wrong-sport', sport: 'soccer' },
    { id: 'bad-score', homeScore: null }
  ].map(patch => ({ ...games[0], homeScore: 999, awayScore: 999, ...patch }));
  assert.deepEqual(basketballPrediction(fixture, [...games, ...extra], options), baseline);
  const earlier = { asOf: '2025-01-25T00:00:00Z' };
  const poisoned = games.map(g => Date.parse(g.kickoff) >= Date.parse(earlier.asOf)
    ? { ...g, homeScore: 9999, awayScore: 9999 } : g);
  assert.deepEqual(basketballPrediction(fixture, poisoned, earlier), basketballPrediction(fixture, games, earlier));
});

test('omitted asOf uses now as an upper bound', () => {
  const originalNow = Date.now;
  try {
    Date.now = () => Date.parse('2025-01-25T00:00:00Z');
    assert.deepEqual(basketballPrediction(fixture, history()),
      basketballPrediction(fixture, history(), { asOf: '2025-01-25T00:00:00Z' }));
  } finally { Date.now = originalNow; }
});

test('deduplicates IDs and event identities and sorts newest first without mutating input', () => {
  const games = history();
  const copy = structuredClone(games);
  const baseline = basketballPrediction(fixture, games, options);
  assert.deepEqual(basketballPrediction(fixture, [...games].reverse(), options), baseline);
  assert.deepEqual(basketballPrediction(fixture,
    [...games, ...games, { ...games[0], id: 'provider-duplicate' }], options), baseline);
  assert.deepEqual(games, copy);
  assert.deepEqual(baseline.sample, [10, 10]);
});

test('markets are complementary estimates with fair odds and no winner bets', () => {
  const result = basketballPrediction(fixture, history(), options);
  assert.equal(result.markets.length, 4);
  assert.equal(result.validation, 'unvalidated');
  assert.equal(result.source, 'Voltron basketball v2');
  for (const category of ['totals', 'spread']) {
    const pair = result.markets.filter(m => m.category === category);
    assert.equal(pair.length, 2);
    assert.ok(Math.abs(pair[0].probability + pair[1].probability - 100) < 1e-10);
    for (const m of pair) {
      assert.ok(m.probability > 0 && m.probability < 100);
      assert.ok(Math.abs(m.fairOdds * m.probability / 100 - 1) < 1e-10);
      assert.match(m.label, /estimate/);
      assert.doesNotMatch(m.key + m.category + m.label, /winner|moneyline|straight/i);
      assert.equal(Math.abs(m.line % 1), 0.5);
    }
    if (category === 'spread') assert.equal(pair[0].line, -pair[1].line);
  }
});

test('abstains below either team minimum or league minimum', () => {
  const games = history();
  for (const subset of [[], games.slice(0, 19), games.filter((_, i) => i >= 5),
    games.filter((_, i) => i < 10 || i >= 15)]) {
    const result = basketballPrediction(fixture, subset, options);
    assert.deepEqual(result.markets, []);
    assert.equal(result.expectedTotal, null);
    assert.ok(result.warnings.some(w => w.includes('Abstained')));
  }
  assert.equal(basketballPrediction(fixture, games.filter((_, i) => i >= 4), options).markets.length, 4);
});

test('invalid timestamps abstain and constant scores retain variance floors', () => {
  assert.deepEqual(basketballPrediction(fixture, history(), { asOf: 'invalid' }).markets, []);
  const result = basketballPrediction(fixture, history().map(g => ({ ...g, homeScore: 90, awayScore: 90 })), options);
  assert.equal(result.factors[1].totalVariance, 144);
  assert.equal(result.factors[1].marginVariance, 100);
  assert.equal(result.expectedTotal, 180);
  assert.ok(result.markets.every(m => Number.isFinite(m.fairOdds)));
});
