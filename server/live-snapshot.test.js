import { test } from 'node:test';
import assert from 'node:assert/strict';
import { normalizeLiveSummary } from './live-snapshot.js';

test('keeps identifiable soccer events and distinguishes an injury substitution from a stoppage', () => {
  const fixture = { providerId: '10', sport: 'soccer', homeId: '1', awayId: '2', kickoff: '2026-12-02T18:00:00Z' };
  const team = { id: '1' };
  const attacker = { id: '21', displayName: 'A. Forward' };
  const replacement = { id: '22', displayName: 'A. Substitute' };
  const players = (...athletes) => athletes.map(athlete => ({ athlete }));
  const data = {
    header: { competitions: [{
      id: '10',
      competitors: [
        { homeAway: 'home', team: { ...team, displayName: 'Home' }, score: '1' },
        { homeAway: 'away', team: { id: '2', displayName: 'Away' }, score: '0' },
      ],
      status: { period: 2, displayClock: "65'", type: { state: 'in' } },
    }] },
    keyEvents: [
      { id: '1', scoringPlay: true, type: { type: 'goal---header' }, team, participants: players(attacker) },
      { id: '2', type: { type: 'second-yellow-card' }, team, participants: players({ id: '23' }) },
      { id: '3', type: { type: 'substitution' }, clock: { displayValue: "59'" }, team, participants: players(replacement, attacker) },
      { id: '4', type: { type: 'substitution' }, clock: { displayValue: "61'" }, team, participants: players({ id: '24' }, { id: '25' }) },
      { id: '5', type: { type: 'goal' }, shootout: true, team, participants: players(attacker) },
    ],
    commentary: [
      { text: 'Substitution, Home. A. Substitute replaces A. Forward because of an injury.', time: { displayValue: "59'" } },
      { text: 'Delay in match because of an injury to another player.', time: { displayValue: "61'" } },
    ],
    rosters: [{ team, roster: [{ athlete: attacker, starter: true, subbedOut: true, stats: [{ name: 'shotsOnTarget', value: 3 }] }] }],
  };
  const snapshot = normalizeLiveSummary(data, fixture);
  assert.deepEqual(snapshot.events.map(event => event.kind), ['goal', 'yellow-red-card', 'substitution', 'substitution']);
  assert.equal(snapshot.events[0].playerId, '21');
  assert.equal(snapshot.events[2].replacedId, '21');
  assert.equal(snapshot.events[2].injuryRelated, true);
  assert.equal(snapshot.events[3].injuryRelated, false);
  assert.equal(snapshot.injuries.length, 2);
  assert.equal(snapshot.players[0].shotsOnTarget, 3);
  assert.equal(snapshot.stats.home.possession, null);
});
