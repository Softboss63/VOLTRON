import test from 'node:test';
import assert from 'node:assert/strict';
import { analyze } from './daily-predictions.js';

const fixture = sport => ({ id: 'target', sport, homeId: 'h', awayId: 'a', leagueId: 'league', leagueSlug: 'nba', kickoff: '2099-01-01T00:00:00Z' });
for (const sport of ['soccer', 'basketball']) {
  test(`${sport}: empty history produces labeled finite baseline markets`, () => {
    const p = analyze(fixture(sport), []);
    assert.equal(p.state, 'ready');
    assert.equal(p.lowHistory, true);
    assert.ok(p.markets.length);
    for (const m of p.markets) {
      assert.ok(Number.isFinite(m.probability) && m.probability > 0 && m.probability < 100);
      assert.ok(Number.isFinite(m.fairOdds) && m.fairOdds > 1);
    }
  });
  test(`${sport}: sparse history changes baseline; duplicates and future results do not`, t => {
    t.mock.method(Date, 'now', () => Date.parse('2026-12-03T08:00:00Z'));
    const f = fixture(sport);
    const g = { ...f, id: 'past', kickoff: new Date(Date.now() - 86400000).toISOString(), status: 'completed', homeScore: sport === 'soccer' ? 4 : 130, awayScore: sport === 'soccer' ? 2 : 110 };
    const p = analyze(f, [g]);
    assert.notDeepEqual(p.expectedScores, analyze(f, []).expectedScores);
    assert.deepEqual(p.expectedScores, analyze(f, [g, g, { ...g, id: 'future', kickoff: '2100-01-01T00:00:00Z' }]).expectedScores);
    assert.deepEqual(p.sample, [1, 1]);
  });
}
