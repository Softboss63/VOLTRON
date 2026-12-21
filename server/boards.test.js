import test from 'node:test';
import assert from 'node:assert/strict';
import { createBoards } from './boards.js';
import { createDailyPredictions } from './daily-predictions.js';
import { createLiveFeed } from './live-feed.js';
import { matchStage } from '../src/match-stage.js';

// 2026-12-21, the day Franklin saw crypto predictions and no soccer at all:
// SportyBet was rate-limiting us, the football-data.org bridge served the
// board, and an early return skipped the daily job entirely. These tests
// pin every board source to the same registration and prediction path.

const HOUR = 3600000;
const at = hours => new Date(Date.now() + hours * HOUR).toISOString();
// Exactly the shape mapFootballData produces: football-data team IDs, no
// ESPN league slug, delayed scores, no odds.
const bridgeFixture = (id, home, away, hours, state = 'pre') => ({
  id: `football-data:${id}`, providerId: String(id), provider: 'football-data',
  sport: 'soccer', league: 'Premier League', leagueId: '2021', country: 'England',
  leagueSlug: null, home, away, homeId: '61', awayId: '58',
  kickoff: at(hours), state,
  status: state === 'in' ? 'In play · delayed score' : 'Scheduled',
  homeScore: state === 'in' ? 1 : null, awayScore: state === 'in' ? 0 : null,
  neutralSite: false, bridge: true, sourceUrl: 'https://www.football-data.org/',
});
const bridgeBoard = fixtures => ({ date: '2026-12-21', fixtures, bridge: true,
  errors: ['SportyBet data is unavailable right now — showing current fixtures from football-data.org (free bridge, 12 competitions, delayed scores, no odds).'],
  source: 'football-data.org bridge (delayed scores)',
  fetchedAt: new Date().toISOString(), timezone: 'Africa/Lagos' });

function harness({ saved = {}, bridge = null, stored = [] } = {}) {
  const savedPredictions = {};
  const store = {
    list: async () => ({ ...savedPredictions }),
    fixtures: async () => {}, history: async () => {},
    save: async (_date, fixture, prediction) => { savedPredictions[fixture.id] = prediction; },
  };
  // The real feed, so the test proves what bridge IDs actually do to
  // history(): leagueSlug is null, it throws before any network call.
  const feed = createLiveFeed({ fetcher: async () => { throw new Error('no network in tests'); } });
  const daily = createDailyPredictions({ feed, store });
  const fixtures = new Map();
  const boards = createBoards({
    snapshots: { load: async key => saved[key] ?? null, storedFixtures: async () => stored },
    sportyBet: {
      daily: async () => { throw new Error('SportyBet 19411'); },
      live: async () => { throw new Error('SportyBet 19411'); },
    },
    bridgeFixtures: async () => bridge,
    fixtures, daily,
    startDaily: (date, rows) => daily.start(date, rows),
    today: () => '2026-12-21',
  });
  return { ...boards, daily, fixtures, savedPredictions };
}

test('a bridge board starts the daily job and saves predictions, like a SportyBet board', async () => {
  const rows = [bridgeFixture(560701, 'Chelsea FC', 'Aston Villa FC', 7),
    bridgeFixture(567383, 'Rio Ave FC', 'Sport Lisboa e Benfica', 6)];
  const h = harness({ bridge: bridgeBoard(rows) });
  const board = await h.loadSportyBoard('2026-12-21');
  assert.deepEqual(board.fixtures.map(f => f.id), rows.map(f => f.id));
  // Registration: /api/predictions/:id and pick saving look fixtures up here.
  assert.deepEqual([...h.fixtures.keys()].sort(), rows.map(f => f.id).sort());
  assert.notEqual(h.daily.status('2026-12-21').state, 'idle',
    'the daily job must start on a bridge day, not sit idle');
  await h.daily.wait();
  const job = h.daily.status('2026-12-21');
  assert.equal(job.state, 'complete');
  assert.equal(job.saved, 2);
  for (const row of rows) {
    const p = h.savedPredictions[row.id];
    assert.ok(p, `prediction saved for ${row.home}`);
    assert.equal(p.state, 'ready');
    assert.ok(p.markets.length > 0);
    // Honest about its evidence: bridge fixtures have no ESPN history, so
    // this is the labelled prior-only baseline, never dressed as analysis.
    assert.equal(p.lowHistory, true);
    assert.match(p.warnings.join(' '), /Historical feed unavailable/);
    assert.match(p.warnings.join(' '), /prior-only/);
    assert.deepEqual(p.sample, [0, 0]);
  }
});

test('a merged board (bridge soccer + saved basketball) also runs the daily job', async () => {
  const basketball = { id: 'sportybet:nba1', providerId: 'nba1', provider: 'sportybet',
    sport: 'basketball', league: 'NBA', leagueId: 'nba', leagueSlug: null,
    home: 'Lakers', away: 'Celtics', homeId: 'l', awayId: 'c',
    kickoff: at(9), state: 'pre', status: 'Scheduled', neutralSite: false };
  const h = harness({
    saved: { 'board:2026-12-21': { date: '2026-12-21', snapshot: true, snapshotAgeMinutes: 400,
      fixtures: [basketball], errors: [], fetchedAt: at(-7) } },
    bridge: bridgeBoard([bridgeFixture(1, 'Chelsea FC', 'Aston Villa FC', 7)]),
  });
  const board = await h.loadSportyBoard('2026-12-21');
  assert.deepEqual(board.fixtures.map(f => f.id), ['football-data:1', 'sportybet:nba1']);
  await h.daily.wait();
  assert.equal(h.daily.status('2026-12-21').saved, 2);
});

test('a two-day-old live board is retired, not presented as live today', async () => {
  const stale = { date: '2026-12-19', snapshot: true, snapshotAgeMinutes: 3196,
    fetchedAt: at(-53), source: 'SportyBet live fixtures', timezone: 'Africa/Lagos',
    errors: ['SportyBet is rate-limiting us right now — showing the last saved board from 3196 minutes ago. It refreshes automatically.'],
    fixtures: [{ id: 'sportybet:sr:match:1', provider: 'sportybet', sport: 'soccer',
      league: 'J1 League', home: 'Kashima Antlers', away: 'Tokyo Verdy',
      kickoff: at(-54), state: 'in', status: '2nd half', homeScore: 1, awayScore: 0 }] };
  // Bridge has today's games but none in play yet; the database has one of
  // today's matches that kicked off half an hour ago.
  const todayGame = { ...bridgeFixture(9, 'Chelsea FC', 'Aston Villa FC', -0.5), bridge: undefined };
  const h = harness({ saved: { 'board:live': stale },
    bridge: bridgeBoard([bridgeFixture(2, 'Rio Ave FC', 'Sport Lisboa e Benfica', 6)]),
    stored: [todayGame] });
  const board = await h.loadSportyLive();
  assert.ok(!board.fixtures.some(f => f.id === 'sportybet:sr:match:1'),
    'December 19 games cannot still be in play');
  assert.deepEqual(board.fixtures.map(f => f.id), ['football-data:9'],
    "today's saved match takes the stale board's place");
  assert.match(board.errors.join(' '), /3196 minutes ago/);
  assert.match(board.errors.join(' '), /can.t still be in play/);
});

test('bridge live games register like SportyBet ones, and stale basketball does not ride along', async () => {
  const h = harness({
    saved: { 'board:live': { date: '2026-12-19', snapshot: true, snapshotAgeMinutes: 3196,
      fetchedAt: at(-53), errors: [],
      fixtures: [{ id: 'sportybet:nba-old', provider: 'sportybet', sport: 'basketball',
        league: 'NBA', home: 'Lakers', away: 'Celtics', kickoff: at(-54),
        state: 'in', status: 'Q4', homeScore: 90, awayScore: 88 }] } },
    bridge: bridgeBoard([bridgeFixture(3, 'Chelsea FC', 'Aston Villa FC', -1, 'in')]),
  });
  const board = await h.loadSportyLive();
  assert.deepEqual(board.fixtures.map(f => f.id), ['football-data:3']);
  assert.ok(h.fixtures.has('football-data:3'), 'live analysis looks the fixture up here');
  assert.ok(h.fixtures.get('football-data:3').observedAt);
});

test('the page itself never stages a days-old kickoff as live', () => {
  const now = Date.now();
  assert.equal(matchStage({ state: 'in', kickoff: at(-54) }, now), 'waiting');
  assert.equal(matchStage({ state: 'in', kickoff: at(-1) }, now), 'in');
  assert.equal(matchStage({ state: 'pre', kickoff: at(2) }, now), 'pre');
  assert.equal(matchStage({ state: 'post', kickoff: at(-54) }, now), 'post');
});
