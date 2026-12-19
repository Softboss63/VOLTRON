import test from 'node:test';
import assert from 'node:assert/strict';
import { mapFootballData, legsFromOdds, buildBridgeTicket, bridgeFixtures, bridgeSelections, mergeBridgeBoard } from './bridge.js';

test('bridge fixtures query a non-empty range (v4 dateTo is exclusive) and keep the Lagos date', async () => {
  let url = '';
  const fetcher = async u => { url = u; return { ok: true, json: async () => ({ matches: [
    { id: 1, status: 'TIMED', utcDate: '2026-12-19T15:00:00Z', competition: { name: 'Premier League' },
      homeTeam: { name: 'A' }, awayTeam: { name: 'B' }, score: { fullTime: {} } },
    // 23:30 UTC on the 18th is already the 19th in Lagos: belongs to the 19th.
    { id: 2, status: 'TIMED', utcDate: '2026-12-18T23:30:00Z', competition: { name: 'La Liga' },
      homeTeam: { name: 'C' }, awayTeam: { name: 'D' }, score: { fullTime: {} } },
    { id: 3, status: 'TIMED', utcDate: '2026-12-20T15:00:00Z', competition: { name: 'Serie A' },
      homeTeam: { name: 'E' }, awayTeam: { name: 'F' }, score: { fullTime: {} } },
  ] }) }; };
  const board = await bridgeFixtures('2026-12-19', { fetcher, token: 'test' });
  assert.match(url, /dateFrom=2026-12-18&dateTo=2026-12-20/);
  assert.deepEqual(board.fixtures.map(f => f.id), ['football-data:1', 'football-data:2']);
});

test('mergeBridgeBoard replaces stale soccer, keeps saved basketball with its age', () => {
  const saved = { snapshotAgeMinutes: 65, fixtures: [
    { id: 's1', sport: 'soccer', state: 'in' }, { id: 'b1', sport: 'basketball', state: 'in' }] };
  const bridge = { bridge: true, source: 'football-data.org bridge (delayed scores)',
    errors: ['bridge notice'], fixtures: [
      { id: 'f1', sport: 'soccer', state: 'in' }, { id: 'f2', sport: 'soccer', state: 'pre' }] };
  const live = mergeBridgeBoard(saved, bridge, { live: true });
  assert.deepEqual(live.fixtures.map(f => f.id), ['f1', 'b1']);
  assert.match(live.errors.join(' '), /65 minutes ago/);
  const prematch = mergeBridgeBoard(saved, bridge);
  assert.deepEqual(prematch.fixtures.map(f => f.id), ['f1', 'f2', 'b1']);
  assert.equal(mergeBridgeBoard(saved, { fixtures: [] }, { live: true }), null);
});

test('bridge fixtures map states and label delayed scores', () => {
  const rows = mapFootballData({ matches: [
    { id: 1, status: 'IN_PLAY', utcDate: '2026-12-18T18:00:00Z', competition: { id: 2021, name: 'Premier League' },
      homeTeam: { id: 57, name: 'Arsenal FC' }, awayTeam: { id: 61, name: 'Chelsea FC' },
      score: { fullTime: { home: 1, away: 0 } } },
    { id: 2, status: 'POSTPONED', utcDate: '2026-12-18T18:00:00Z', homeTeam: { name: 'A' }, awayTeam: { name: 'B' } },
  ] });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].state, 'in');
  assert.match(rows[0].status, /delayed/);
  assert.equal(rows[0].bridge, true);
});

test('bridge legs exclude straight wins and live games, de-vig pairs', () => {
  const future = new Date(Date.now() + 3600000).toISOString();
  const past = new Date(Date.now() - 3600000).toISOString();
  const event = (id, time) => ({ id, home_team: 'H' + id, away_team: 'A' + id, commence_time: time,
    bookmakers: [{ title: 'Book', markets: [
      { key: 'h2h', outcomes: [{ name: 'H', price: 1.5 }, { name: 'A', price: 2.5 }] },
      { key: 'totals', outcomes: [{ name: 'Over', price: 1.8, point: 2.5 }, { name: 'Under', price: 2.0, point: 2.5 }] },
    ] }] });
  const legs = legsFromOdds([event('1', future), event('2', past)], { sport: 'soccer', name: 'EPL' });
  assert.equal(legs.length, 2);
  assert.ok(legs.every(l => l.market === 'totals' && l.kind === 'prematch'));
  assert.ok(Math.abs(legs.reduce((a, l) => a + l.probability, 0) - 100) < 0.01);
});

test('bridge ticket needs 5+ games, 3.00+ combined, one leg per game, no code', () => {
  const leg = i => ({ fixtureId: 'f' + i, kind: 'prematch', odds: 1.4, probability: 70 - i,
    home: 'H', away: 'A', label: 'Over 2.5', kickoff: new Date(Date.now() + 3600000).toISOString() });
  assert.equal(buildBridgeTicket([1, 2, 3, 4].map(leg)), null);
  const ticket = buildBridgeTicket([1, 2, 3, 4, 5, 6, 5].map(leg));
  assert.ok(ticket.legs.length >= 5);
  assert.equal(new Set(ticket.legs.map(l => l.fixtureId)).size, ticket.legs.length);
  assert.ok(ticket.combinedOdds >= 3);
  assert.equal(ticket.bookingCode, null);
});

test('bridge is a graceful no-op without keys and caches selections', async () => {
  assert.equal(await bridgeFixtures('2026-12-18', { token: '' }), null);
  assert.equal(await bridgeSelections({ key: '' }), null);
  let calls = 0;
  const fetcher = async () => { calls++; return { ok: true, json: async () => [] }; };
  // Empty markets throw inside the cache and back off; no crash, no ticket.
  assert.equal(await bridgeSelections({ fetcher, key: 'test' }), null);
  const after = calls;
  assert.equal(await bridgeSelections({ fetcher, key: 'test' }), null);
  assert.equal(calls, after); // failure cached, quota protected
});

test('bridge ticket is today-first: January legs never pad a Saturday ticket', () => {
  const now = Date.parse('2026-12-19T06:53:00Z'); // Saturday 07:53 WAT
  const leg = (id, kickoff, probability, odds = 1.35) => ({ fixtureId: id, kind: 'prematch',
    odds, probability, home: 'H' + id, away: 'A' + id, label: 'Over 2.5', kickoff });
  const legs = [
    // The exact failure Frankin saw: stronger January legs beat Saturday ones.
    leg('jan1', '2027-01-03T20:00:00Z', 72), leg('jan2', '2027-01-02T13:00:00Z', 71),
    leg('jan3', '2027-01-02T17:30:00Z', 70),
    leg('sat1', '2026-12-19T15:00:00Z', 69), leg('sat2', '2026-12-19T15:15:00Z', 68),
    leg('sat3', '2026-12-19T17:30:00Z', 67), leg('sat4', '2026-12-19T20:00:00Z', 66),
    leg('sat5', '2026-12-19T12:30:00Z', 65),
    leg('started', '2026-12-19T06:00:00Z', 90), // already kicked off: excluded
  ];
  const ticket = buildBridgeTicket(legs, { now });
  assert.equal(ticket.todayLegs, 5);
  assert.match(ticket.window, /Today/);
  assert.ok(ticket.legs.every(l => l.kickoff.startsWith('2026-12-19')));
  assert.ok(ticket.combinedOdds >= 3);
});

test('bridge ticket falls back to 48 hours, labelled, when today cannot clear the rules', () => {
  const now = Date.parse('2026-12-19T06:53:00Z');
  const leg = (id, kickoff, probability) => ({ fixtureId: id, kind: 'prematch', odds: 1.35,
    probability, home: 'H', away: 'A', label: 'Over 2.5', kickoff });
  const ticket = buildBridgeTicket([
    leg('sat1', '2026-12-19T15:00:00Z', 69), leg('sat2', '2026-12-19T17:30:00Z', 68),
    leg('sun1', '2026-12-20T14:00:00Z', 67), leg('sun2', '2026-12-20T16:30:00Z', 66),
    leg('sun3', '2026-12-20T20:00:00Z', 65), leg('jan1', '2027-01-02T13:00:00Z', 99),
  ], { now });
  assert.equal(ticket.todayLegs, 2);
  assert.match(ticket.window, /48 hours/);
  assert.match(ticket.note, /today-only ticket could not/i);
  assert.ok(!ticket.legs.some(l => l.fixtureId === 'jan1'));
});
