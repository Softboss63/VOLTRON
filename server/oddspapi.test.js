import test from 'node:test';
import assert from 'node:assert/strict';
import { syncOddspapi, dailySelections, oddspapiLegs, legsFromOddspapiFixture,
  trimCatalogue, matchLeagues, ODDSPAPI_MONTHLY_CEILING } from './oddspapi.js';

// Fixtures shaped from the documented v4 examples (oddspapi.io/docs,
// checked 2026-12-20). No real key anywhere: the fake fetcher never leaves
// the process, and the key passed in is an obvious dummy.
const NOW = Date.parse('2026-12-20T08:00:00.000Z'); // 09:00 WAT, a Sunday
const at = (hours) => new Date(NOW + hours * 3600000).toISOString();

const TOURNAMENTS = [
  { tournamentId: 17, tournamentSlug: 'premier-league', tournamentName: 'Premier League', categorySlug: 'england', categoryName: 'England', futureFixtures: 100, upcomingFixtures: 10, liveFixtures: 0 },
  { tournamentId: 8, tournamentSlug: 'laliga', tournamentName: 'LaLiga', categorySlug: 'spain', categoryName: 'Spain', futureFixtures: 300, upcomingFixtures: 8, liveFixtures: 0 },
  { tournamentId: 999, tournamentSlug: 'premier-league', tournamentName: 'Premier League', categorySlug: 'russia', categoryName: 'Russia', futureFixtures: 40, upcomingFixtures: 2, liveFixtures: 0 },
  { tournamentId: 7, tournamentSlug: 'uefa-champions-league', tournamentName: 'UEFA Champions League', categorySlug: 'international-clubs', categoryName: 'International Clubs', futureFixtures: 108, upcomingFixtures: 0, liveFixtures: 0 },
];

const MARKETS = [
  { marketId: 101, marketLength: 3, marketName: 'Full Time Result', playerProp: false, sportId: 10, handicap: 0, period: 'fulltime', marketType: '1x2',
    outcomes: [{ outcomeId: 101, outcomeName: '1' }, { outcomeId: 102, outcomeName: 'X' }, { outcomeId: 103, outcomeName: '2' }] },
  { marketId: 104, marketLength: 2, marketName: 'Both Teams To Score', playerProp: false, sportId: 10, handicap: 0, period: 'fulltime', marketType: 'bothteamsscore',
    outcomes: [{ outcomeId: 104, outcomeName: 'Yes' }, { outcomeId: 105, outcomeName: 'No' }] },
  { marketId: 108, marketLength: 2, marketName: 'Over Under Full Time', playerProp: false, sportId: 10, handicap: 1.5, period: 'fulltime', marketType: 'totals',
    outcomes: [{ outcomeId: 108, outcomeName: 'Over' }, { outcomeId: 109, outcomeName: 'Under' }] },
  { marketId: 110, marketLength: 2, marketName: 'Over Under Full Time', playerProp: false, sportId: 10, handicap: 2.5, period: 'fulltime', marketType: 'totals',
    outcomes: [{ outcomeId: 110, outcomeName: 'Over' }, { outcomeId: 111, outcomeName: 'Under' }] },
  { marketId: 112, marketLength: 2, marketName: 'Over Under Full Time', playerProp: false, sportId: 10, handicap: 3.5, period: 'fulltime', marketType: 'totals',
    outcomes: [{ outcomeId: 112, outcomeName: 'Over' }, { outcomeId: 113, outcomeName: 'Under' }] },
  { marketId: 120, marketLength: 2, marketName: 'Double Chance', playerProp: false, sportId: 10, handicap: 0, period: 'fulltime', marketType: 'doublechance',
    outcomes: [{ outcomeId: 120, outcomeName: '1X' }, { outcomeId: 121, outcomeName: '2' }] },
  { marketId: 130, marketLength: 2, marketName: 'Asian Handicap', playerProp: false, sportId: 10, handicap: -0.5, period: 'fulltime', marketType: 'spreads',
    outcomes: [{ outcomeId: 130, outcomeName: '1' }, { outcomeId: 131, outcomeName: '2' }] },
  { marketId: 140, marketLength: 2, marketName: 'Over Under First Half', playerProp: false, sportId: 10, handicap: 0.5, period: 'p1', marketType: 'totals',
    outcomes: [{ outcomeId: 140, outcomeName: 'Over' }, { outcomeId: 141, outcomeName: 'Under' }] },
];

const fixture = (id, tournamentId, home, away, hours) => ({
  fixtureId: id, participant1Id: 35, participant2Id: 34, sportId: 10, tournamentId,
  seasonId: 130281, statusId: 0, hasOdds: true, startTime: at(hours),
  trueStartTime: null, trueEndTime: null, updatedAt: at(-2), statusName: 'Pre-Game',
  participant1Name: home, participant1ShortName: home, participant1Abbr: 'HOM',
  participant2Name: away, participant2ShortName: away, participant2Abbr: 'AWY',
  sportName: 'Soccer', tournamentSlug: 'premier-league', categorySlug: 'england',
  categoryName: 'England', tournamentName: 'Premier League',
});

// Twelve games today (Lagos) across two leagues, plus one far away, so the
// slip builder has a real choice and today-first is actually tested.
const PL = Array.from({ length: 7 }, (_, i) =>
  fixture(`id-pl-${i}`, 17, `Home ${i}`, `Away ${i}`, 3 + i));
const LL = Array.from({ length: 5 }, (_, i) =>
  fixture(`id-ll-${i}`, 8, `Casa ${i}`, `Fuera ${i}`, 4 + i));
const FAR = fixture('id-pl-far', 17, 'Far Home', 'Far Away', 24 * 6);

const priced = (price, mainLine = false) => ({ players: { 0: { active: true, betslip: null,
  bookmakerOutcomeId: 'x', changedAt: at(-1), limit: null, playerName: null,
  price, priceAmerican: '-100', priceFractional: '1/1', mainLine, exchangeMeta: null } } });
const market = (outcomes) => ({ bookmakerMarketId: 'm', marketActive: true, outcomes });

const oddsFixture = (f, seed = 0) => ({
  fixtureId: f.fixtureId, participant1Id: 35, participant2Id: 34, sportId: 10,
  tournamentId: f.tournamentId, statusId: 0, hasOdds: true, startTime: f.startTime,
  bookmakerOdds: { 'pinnacle+30': { bookmakerIsActive: true, bookmakerFixtureId: 'b1',
    fixturePath: 'https://example.invalid', suspended: false, markets: {
      101: market({ 101: priced(2.1), 102: priced(3.4), 103: priced(3.2) }), // 1X2 must never become a leg
      104: market({ 104: priced(1.72 + seed * 0.02), 105: priced(2.08) }),
      108: market({ 108: priced(1.28), 109: priced(3.6) }),
      110: market({ 110: priced(1.88, true), 111: priced(1.94, true) }),
      112: market({ 112: priced(2.9), 113: priced(1.42) }),
      120: market({ 120: priced(1.32 + seed * 0.01), 121: priced(3.3) }),
      130: market({ 130: priced(1.9), 131: priced(1.9) }), // spreads held back until sign convention is verified
    } } },
});

const ACCOUNT = { subscriptions: [{ is_active: true, request_limit: 250, request_count: 0,
  bookmakers: { 'pinnacle+30': { has_live_odds: false, has_player_props: false } },
  sport_ids: [10] }] };

function fakeFetcher({ account = ACCOUNT, fixturesByTournament = { 17: [...PL, FAR], 8: LL },
  odds = null, fail = null } = {}) {
  const calls = [];
  const fetcher = async (url) => {
    const u = new URL(url);
    calls.push({ path: u.pathname, params: Object.fromEntries(u.searchParams) });
    if (fail && u.pathname.endsWith(fail)) {
      return { ok: false, status: 500, text: async () => 'upstream exploded', json: async () => ({}) };
    }
    const leagueFixtures = fixturesByTournament[u.searchParams.get('tournamentId')];
    if (u.pathname.endsWith('/fixtures') && leagueFixtures?.__error) {
      return { ok: false, status: leagueFixtures.__error.status,
        text: async () => leagueFixtures.__error.body, json: async () => ({}) };
    }
    const body = u.pathname.endsWith('/account') ? account
      : u.pathname.endsWith('/tournaments') ? TOURNAMENTS
      : u.pathname.endsWith('/markets') ? MARKETS
      : u.pathname.endsWith('/fixtures') ? (fixturesByTournament[u.searchParams.get('tournamentId')] || [])
      : u.pathname.endsWith('/odds-by-tournaments')
        ? (odds ?? [...PL, FAR, ...LL].map((f, i) => oddsFixture(f, i % 5)))
        : null;
    return { ok: true, status: 200, json: async () => body, text: async () => '' };
  };
  return { fetcher, calls };
}

// In-memory pool that behaves like MySQL where it matters: it counts INSERT
// columns against placeholders and args (the PR #52 lesson), and upserts by
// primary key so idempotence is real, not assumed.
function fakePool() {
  const tables = { oddspapi_fixtures: new Map(), oddspapi_odds: new Map(), oddspapi_state: new Map() };
  const keys = { oddspapi_fixtures: ['fixture_id'],
    oddspapi_odds: ['fixture_id', 'market_id', 'outcome_id'], oddspapi_state: ['id'] };
  return { tables,
    async query() { return [[]]; },
    async execute(sql, args = []) {
      const insert = sql.match(/INSERT INTO (\w+) \(([^)]+)\)\s+VALUES \(([^)]+)\)/s);
      if (insert) {
        const [, table, cols, vals] = insert;
        const columns = cols.split(',').map(s => s.trim());
        const placeholders = (vals.match(/\?/g) || []).length;
        if (columns.length !== placeholders || placeholders !== args.length) {
          throw Object.assign(new Error(
            `Column count doesn't match value count: ${columns.length} columns, ${placeholders} placeholders, ${args.length} args`),
            { code: 'ER_WRONG_VALUE_COUNT_ON_ROW' });
        }
        const row = Object.fromEntries(columns.map((c, i) => [c, args[i]]));
        tables[table].set(keys[table].map(k => row[k]).join('|'), row);
        return [{ affectedRows: 1 }];
      }
      if (sql.startsWith('DELETE FROM oddspapi_odds WHERE fixture_id IN (')) {
        for (const [k, r] of tables.oddspapi_odds) if (args.includes(r.fixture_id)) tables.oddspapi_odds.delete(k);
        return [{ affectedRows: 1 }];
      }
      if (sql.startsWith('DELETE')) return [{ affectedRows: 0 }];
      if (sql.includes('FROM oddspapi_state')) {
        const row = tables.oddspapi_state.get('1');
        return [row ? [{ payload: row.payload }] : []];
      }
      if (sql.includes('JOIN oddspapi_odds')) {
        const [after, before] = args;
        const rows = [];
        for (const o of tables.oddspapi_odds.values()) {
          const f = tables.oddspapi_fixtures.get(o.fixture_id);
          if (!f || f.kickoff <= after || f.kickoff >= before || f.status_id !== 0) continue;
          rows.push({ fixture_id: f.fixture_id, league: f.league, home: f.home, away: f.away,
            kickoff: f.kickoff, market: o.market, label: o.label, odds: o.odds,
            probability: o.probability, bookmaker: o.bookmaker, fetched_at: o.fetched_at });
        }
        return [rows.sort((a, b) => a.kickoff - b.kickoff)];
      }
      return [[]];
    } };
}

const sync = (pool, fetcher, extra = {}) =>
  syncOddspapi(pool, { fetcher, key: 'dummy-test-key', now: NOW, sleep: async () => {}, ...extra });

test('a daily sync stores fixtures and odds in 6-or-fewer billable calls, batched odds', async () => {
  const pool = fakePool();
  const { fetcher, calls } = fakeFetcher();
  const result = await sync(pool, fetcher);
  assert.equal(result.ran, true, JSON.stringify(result));
  assert.equal(result.fixturesStored, 13);
  assert.equal(result.bookmaker, 'pinnacle+30');
  const billable = calls.filter(c => !c.path.endsWith('/account'));
  // Discovery day: 2 catalogue + 2 leagues matched + 1 batched odds call.
  assert.equal(billable.length, 5);
  assert.equal(result.requestsSpent, 5);
  const oddsCalls = calls.filter(c => c.path.endsWith('/odds-by-tournaments'));
  assert.equal(oddsCalls.length, 1);
  assert.equal(oddsCalls[0].params.tournamentIds, '17,8');
  assert.equal(pool.tables.oddspapi_fixtures.size, 13);
  assert.ok(pool.tables.oddspapi_odds.size > 50);
  // Russia's premier-league must not sneak in on a slug match alone.
  assert.deepEqual(matchLeagues(TOURNAMENTS).map(l => l.tournamentId), [17, 8]);
});

test('legs keep Franklin\'s rules: no 1X2, no spreads yet, de-vigged pairs, trimmed totals ladder', () => {
  const legs = legsFromOddspapiFixture(oddsFixture(PL[0]), trimCatalogue(MARKETS), 'pinnacle+30');
  assert.ok(legs.length);
  assert.ok(legs.every(l => ['totals', 'btts', 'doublechance'].includes(l.market)));
  assert.ok(!legs.some(l => l.marketId === 101 || l.marketId === 130 || l.marketId === 140));
  const totalsMarkets = new Set(legs.filter(l => l.market === 'totals').map(l => l.marketId));
  assert.equal(totalsMarkets.size, 2); // main line + most balanced other, not the whole ladder
  assert.ok(totalsMarkets.has(110));
  for (const id of new Set(legs.filter(l => l.market !== 'doublechance').map(l => l.marketId))) {
    const pair = legs.filter(l => l.marketId === id);
    assert.equal(pair.length, 2);
    assert.ok(Math.abs(pair[0].probability + pair[1].probability - 100) < 0.05);
  }
  // The straight away win hiding inside the double-chance market stays out.
  assert.deepEqual(legs.filter(l => l.market === 'doublechance').map(l => l.outcomeId), [120]);
  assert.ok(legs.some(l => l.label === 'Over 2.5 goals'));
  assert.ok(legs.some(l => l.label === 'Both teams to score: Yes'));
  assert.ok(legs.some(l => /1X double chance/.test(l.label)));
});

test('sync is idempotent and the daily window refuses a second run', async () => {
  const pool = fakePool();
  const first = fakeFetcher();
  await sync(pool, first.fetcher);
  const sizes = [pool.tables.oddspapi_fixtures.size, pool.tables.oddspapi_odds.size];
  const second = fakeFetcher();
  const refused = await sync(pool, second.fetcher);
  assert.equal(refused.ran, false);
  assert.match(refused.reason, /Already synced/);
  assert.equal(second.calls.length, 0); // not even /account — the window checks the DB first
  const forced = fakeFetcher();
  const rerun = await sync(pool, forced.fetcher, { force: true });
  assert.equal(rerun.ran, true);
  assert.deepEqual([pool.tables.oddspapi_fixtures.size, pool.tables.oddspapi_odds.size], sizes);
  // Catalogue is cached: a normal day is fixtures + one odds call only.
  assert.equal(forced.calls.filter(c => !c.path.endsWith('/account')).length, 3);
});

test('quota guard refuses a sync it cannot afford, using OddsPapi\'s own count', async () => {
  const pool = fakePool();
  const nearlyOut = { subscriptions: [{ is_active: true, request_limit: 250,
    request_count: ODDSPAPI_MONTHLY_CEILING - 2,
    bookmakers: { 'pinnacle+30': {} }, sport_ids: [10] }] };
  const { fetcher, calls } = fakeFetcher({ account: nearlyOut });
  const result = await sync(pool, fetcher);
  assert.equal(result.ran, false);
  assert.match(result.reason, /Quota guard/);
  assert.equal(calls.length, 1); // /account only, which is unmetered
  assert.equal(pool.tables.oddspapi_fixtures.size, 0);
});

test('an empty or unpriced response never wipes yesterday\'s stored data', async () => {
  const pool = fakePool();
  await sync(pool, fakeFetcher().fetcher);
  const oddsBefore = pool.tables.oddspapi_odds.size;
  const empty = fakeFetcher({ fixturesByTournament: { 17: [], 8: [] } });
  const result = await sync(pool, empty.fetcher, { force: true });
  // All leagues empty is an honest failure, not a sync: yesterday's data
  // and its sync timestamp stay exactly as they were, so the page keeps
  // showing the real data age instead of calling stale odds fresh.
  assert.equal(result.ran, false);
  assert.match(result.error, /no fixtures/i);
  assert.equal(pool.tables.oddspapi_odds.size, oddsBefore);
  assert.equal(empty.calls.filter(c => c.path.endsWith('/odds-by-tournaments')).length, 0);
  const unpriced = fakeFetcher({ odds: [] });
  const failed = await sync(pool, unpriced.fetcher, { force: true });
  assert.equal(failed.ran, false);
  assert.match(failed.error, /no usable/);
  assert.equal(pool.tables.oddspapi_odds.size, oddsBefore);
  // What we spent is still on the counter, failure or not.
  assert.ok(failed.requestsThisMonth > result.requestsThisMonth);
});

test('slips read only the database, today-first, and the bridge is the labelled fallback', async () => {
  const pool = fakePool();
  let bridgeCalls = 0;
  const bridge = async () => { bridgeCalls += 1;
    return { slips: [{ id: 'x' }], source: 'The Odds API free bridge', note: 'bridge note' }; };

  // No key yet: bridge serves, and says why.
  const before = await dailySelections(pool, { bridge, now: NOW, configured: false });
  assert.match(before.selections.source, /fallback \(ODDSPAPI_KEY not set yet\)/);
  assert.equal(before.oddspapi.fallbackReason, 'ODDSPAPI_KEY not set yet');
  assert.equal(bridgeCalls, 1);

  await sync(pool, fakeFetcher().fetcher);
  const after = await dailySelections(pool, { bridge, now: NOW + 3600000, configured: true });
  assert.equal(bridgeCalls, 1); // fresh DB data means the bridge isn't even asked
  assert.match(after.selections.source, /OddsPapi daily fixtures stored in Voltron's database/);
  assert.match(after.selections.source, /5\/250 requests used this month/);
  assert.ok(after.selections.slips.length >= 2, JSON.stringify(after.selections.slips.map(s => s.id)));
  for (const slip of after.selections.slips) {
    assert.ok(slip.combinedOdds >= 3);
    assert.ok(slip.legs.length >= 5);
    assert.equal(new Set(slip.legs.map(l => l.fixtureId)).size, slip.legs.length);
    assert.ok(slip.legs.every(l => l.kind === 'prematch'));
    assert.ok(!slip.legs.some(l => /Far/.test(l.home)), 'today-first: the game six days out stays out');
  }
  assert.ok(after.selections.slips.some(s => s.window === 'Today (Africa/Lagos)'));

  // Two days later the stored data is stale and the bridge takes back over.
  const stale = await dailySelections(pool, { bridge, now: NOW + 48 * 3600000, configured: true });
  assert.equal(bridgeCalls, 2);
  assert.match(stale.oddspapi.fallbackReason, /48h old/);
});

test('no key means no calls at all, and legs come back in slip shape', async () => {
  const pool = fakePool();
  const { fetcher, calls } = fakeFetcher();
  const result = await syncOddspapi(pool, { fetcher, key: undefined, now: NOW });
  assert.equal(result.configured, false);
  assert.equal(calls.length, 0);
  await sync(pool, fakeFetcher().fetcher);
  const legs = await oddspapiLegs(pool, { now: NOW });
  assert.ok(legs.every(l => l.fixtureId.startsWith('oddspapi:') && l.kind === 'prematch'
    && l.odds > 1 && l.probability > 0 && l.home && l.league));
});

test('a thin first bookmaker walks to the next, and says what each returned', async () => {
  // The first live sync: SportyBet priced 12 legs across 38 fixtures.
  const pool = fakePool();
  const account = { subscriptions: [{ is_active: true, request_limit: 250, request_count: 0,
    bookmakers: { sportybet: {}, 'pinnacle+30': {} }, sport_ids: [10] }] };
  const calls = [];
  const fetcher = async (url) => {
    const u = new URL(url);
    calls.push(u.pathname + (u.searchParams.get('bookmaker') ? `:${u.searchParams.get('bookmaker')}` : ''));
    const thin = [{ ...oddsFixture(PL[0]), bookmakerOdds: { sportybet: oddsFixture(PL[0]).bookmakerOdds['pinnacle+30'] } }];
    const body = u.pathname.endsWith('/account') ? account
      : u.pathname.endsWith('/tournaments') ? TOURNAMENTS
      : u.pathname.endsWith('/markets') ? MARKETS
      : u.pathname.endsWith('/fixtures') ? ({ 17: [...PL, FAR], 8: LL }[u.searchParams.get('tournamentId')] || [])
      : u.searchParams.get('bookmaker') === 'sportybet' ? thin
      : [...PL, FAR, ...LL].map((f, i) => oddsFixture(f, i % 5));
    return { ok: true, status: 200, json: async () => body, text: async () => '' };
  };
  const result = await sync(pool, fetcher);
  assert.equal(result.ran, true, JSON.stringify(result));
  assert.equal(result.bookmaker, 'pinnacle+30');
  assert.equal(result.bookAttempts.length, 2);
  assert.equal(result.bookAttempts[0].bookmaker, 'sportybet');
  assert.ok(result.bookAttempts[0].gamesPriced < 10);
  assert.ok(result.bookAttempts[1].gamesPriced >= 10);
  assert.ok(result.legsStored > 50);
});

test('quarter totals lines stay out — SportyBet doesn\'t offer them', () => {
  const catalogue = trimCatalogue([...MARKETS,
    { marketId: 150, marketName: 'Over Under Full Time', playerProp: false, sportId: 10,
      handicap: 2.75, period: 'fulltime', marketType: 'totals',
      outcomes: [{ outcomeId: 150, outcomeName: 'Over' }, { outcomeId: 151, outcomeName: 'Under' }] },
    { marketId: 152, marketName: 'Over Under Full Time', playerProp: false, sportId: 10,
      handicap: 3, period: 'fulltime', marketType: 'totals',
      outcomes: [{ outcomeId: 152, outcomeName: 'Over' }, { outcomeId: 153, outcomeName: 'Under' }] }]);
  assert.ok(!catalogue.some(m => m.marketId === 150));
  assert.ok(catalogue.some(m => m.marketId === 152));
});

test('the book that priced yesterday goes first, so a normal day is one odds call', async () => {
  const pool = fakePool();
  const account = { subscriptions: [{ is_active: true, request_limit: 250, request_count: 0,
    bookmakers: { sportybet: {}, 'pinnacle+30': {} }, sport_ids: [10] }] };
  const make = () => {
    const calls = [];
    const fetcher = async (url) => {
      const u = new URL(url);
      calls.push(u.pathname + (u.searchParams.get('bookmaker') ? `:${u.searchParams.get('bookmaker')}` : ''));
      const thin = [{ ...oddsFixture(PL[0]), bookmakerOdds: { sportybet: oddsFixture(PL[0]).bookmakerOdds['pinnacle+30'] } }];
      const body = u.pathname.endsWith('/account') ? account
        : u.pathname.endsWith('/tournaments') ? TOURNAMENTS
        : u.pathname.endsWith('/markets') ? MARKETS
        : u.pathname.endsWith('/fixtures') ? ({ 17: [...PL, FAR], 8: LL }[u.searchParams.get('tournamentId')] || [])
        : u.searchParams.get('bookmaker') === 'sportybet' ? thin
        : [...PL, FAR, ...LL].map((f, i) => oddsFixture(f, i % 5));
      return { ok: true, status: 200, json: async () => body, text: async () => '' };
    };
    return { fetcher, calls };
  };
  await sync(pool, make().fetcher);
  const day2 = make();
  const result = await sync(pool, day2.fetcher, { force: true });
  assert.equal(result.bookmaker, 'pinnacle+30');
  assert.equal(result.bookAttempts.length, 1);
  assert.ok(!day2.calls.some(c => c.includes('sportybet')));
});

test('a league with no fixtures (404 FIXTURE_NOT_FOUND) does not abort the sync', async () => {
  // Christmas week, 2026-12-22: OddsPapi answered /fixtures with
  // 404 FIXTURE_NOT_FOUND for a league on its winter break, and the sync
  // died on the first empty league instead of pricing the rest.
  const pool = fakePool();
  const notFound = { __error: { status: 404,
    body: '{"error":"FIXTURE_NOT_FOUND","message":"No fixtures found for the specified criteria"}' } };
  const { fetcher, calls } = fakeFetcher({ fixturesByTournament: { 17: notFound, 8: LL } });
  const result = await sync(pool, fetcher);
  assert.equal(result.ran, true, JSON.stringify(result));
  assert.deepEqual(result.emptyLeagues, ['Premier League']);
  assert.equal(result.fixturesStored, LL.length);
  assert.ok(result.legsStored > 0);
  const oddsCalls = calls.filter(c => c.path.endsWith('/odds-by-tournaments'));
  assert.equal(oddsCalls.length, 1);
  assert.equal(oddsCalls[0].params.tournamentIds, '8'); // only leagues with games get priced
  // The lookahead window reaches past a thin week (Boxing Day and beyond)
  // at the same one-request-per-league cost.
  const fixtureCall = calls.find(c => c.path.endsWith('/fixtures'));
  const windowDays = (Date.parse(fixtureCall.params.to) - Date.parse(fixtureCall.params.from)) / 86400000;
  assert.equal(windowDays, 14);
});

test('every league empty fails honestly and keeps the last good sync timestamp', async () => {
  const pool = fakePool();
  await sync(pool, fakeFetcher().fetcher);
  const stateBefore = JSON.parse(pool.tables.oddspapi_state.get('1').payload);
  const oddsBefore = pool.tables.oddspapi_odds.size;
  const notFound = { __error: { status: 404,
    body: '{"error":"FIXTURE_NOT_FOUND","message":"No fixtures found for the specified criteria"}' } };
  const { fetcher, calls } = fakeFetcher({ fixturesByTournament: { 17: notFound, 8: notFound } });
  const result = await sync(pool, fetcher, { force: true });
  assert.equal(result.ran, false);
  assert.match(result.error, /no fixtures/i);
  assert.match(result.error, /Premier League/);
  assert.equal(calls.filter(c => c.path.endsWith('/odds-by-tournaments')).length, 0);
  assert.equal(pool.tables.oddspapi_odds.size, oddsBefore);
  const stateAfter = JSON.parse(pool.tables.oddspapi_state.get('1').payload);
  assert.equal(stateAfter.lastSyncAt, stateBefore.lastSyncAt); // stale stays labelled stale
  assert.match(stateAfter.lastError, /no fixtures/i);
  assert.ok(result.requestsThisMonth > stateBefore.requestsThisMonth); // spend still counted
});

test('a failed sync starts a retry gap so public pokes cannot burn the quota', async () => {
  const pool = fakePool();
  pool.tables.oddspapi_state.set('1', { id: 1, payload: JSON.stringify({
    lastError: 'OddsPapi /fixtures returned 500',
    lastAttemptAt: new Date(NOW - 10 * 60000).toISOString(),
    requestsThisMonth: 26,
  }) });
  const { fetcher, calls } = fakeFetcher();
  const result = await sync(pool, fetcher);
  assert.equal(result.ran, false);
  assert.equal(calls.length, 0, 'no billable call inside the failure gap');
  assert.match(result.reason, /quota/);
});
