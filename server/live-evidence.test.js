import test from 'node:test';
import assert from 'node:assert/strict';
import { liveSnapshot } from './sporty-live.js';
import { matchTeams, combineStats, createLiveEvidence } from './live-evidence.js';
import { predictInPlay } from './inplay-model.js';

const now = Date.parse('2026-12-02T20:00Z');
const game = { sport: 'soccer', state: 'in', id: 'sportybet:x', home: 'Alpha FC', away: 'Beta',
  homeId: 'a', awayId: 'b', homeScore: 1, awayScore: 0, period: 'H2', clock: '65:37',
  observedAt: new Date(now).toISOString(), kickoff: '2026-12-02T18:40Z' };
const base = liveSnapshot(game);
const predict = s => predictInPlay(s, null, now);
const other = { ...base.fixture, home: 'Alpha', homeId: '1', awayId: '2' };

test('join only unique fixtures with both teams in order and nearby kickoff', () => {
  assert.equal(matchTeams(game, [other]), other);
  assert.equal(matchTeams(game, [other, other]), null);
  assert.equal(matchTeams(game, [{ ...other, away: 'Gamma' }]), null);
  assert.equal(matchTeams(game, [{ ...other, kickoff: game.observedAt }]), null);
});
test('live stats update rates only for consistent scores and clocks', () => {
  const details = { ...base, fixture: other, stats: { home: { shotsOnTarget: 9 }, away: {} },
    events: [{ kind: 'red-card', teamId: '2' }] };
  const merged = combineStats(base, details);
  assert.equal(merged.events[0].teamId, 'b');
  assert.ok(predict(merged).expectedRemaining.home > predict(base).expectedRemaining.home);
  for (const change of [{ clock: '60' }, { awayScore: 1 }, { state: 'post' }])
    assert.equal(combineStats(base, { ...details, fixture: { ...other, ...change } }), base);
});
test('earlier team history changes forecast and feed failure leaves score model available', async () => {
  const enrich = createLiveEvidence({ feed: { daily: async () => { throw Error('offline'); } } });
  assert.equal(await enrich(base), base);
  const form = { sample: [6, 7], expectedScores: { home: 3, away: 1 } };
  assert.ok(predict({ ...base, history: form }).expectedRemaining.home > predict(base).expectedRemaining.home);
});
test('provider clock handles added time, halftime and basketball quarter countdown', () => {
  const at = change => predict(liveSnapshot({ ...game, ...change }));
  assert.equal(at({ clock: '92:15' }).clock.remaining, 3);
  assert.equal(at({ period: 'HT', clock: '' }).clock.remaining, 50);
  assert.equal(at({ sport: 'basketball', league: 'Euro', period: 'Q2', periodRemaining: '2:30' }).clock.remaining, 22.5);
  assert.equal(at({ sport: 'basketball', league: 'NBA', period: 'OT1', periodRemaining: '2:30' }).state, 'unavailable');
  assert.equal(at({ observedAt: new Date(now - 100000).toISOString() }).state, 'unavailable');
});
