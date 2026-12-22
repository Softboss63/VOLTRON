import test from 'node:test';
import assert from 'node:assert/strict';
import { applySportyBetCodes, bookingCodesEnabled, codeSyncStatus, legPick, matchPoolFixture, parseClaimRows,
  sanitizeCodes, syncSportyBetCodes, teamTokens } from './sportybet-codes.js';
import { marketFor, matchOutcome } from './sportybet.js';

const NOW = Date.parse('2026-12-20T07:30:00Z'); // 08:30 WAT
const iso = ms => new Date(ms).toISOString();
const H = 3600000;

// Fake pool that counts INSERT columns/placeholders like MySQL — PR #53
// shipped 26 columns with 25 placeholders because the fake didn't.
function fakePool() {
  const claims = new Map();
  let state = null;
  return {
    claims, get state() { return state; }, setState(v) { state = v; },
    query: async () => [[]],
    execute: async (sql, args = []) => {
      const insert = /INSERT(?: IGNORE)? INTO \w+ \(([^)]+)\) VALUES \(([^)]+)\)/.exec(sql);
      if (insert) {
        const columns = insert[1].split(',').length;
        const placeholders = (insert[2].match(/\?/g) || []).length;
        assert.equal(placeholders, columns, `Column count doesn't match: ${columns} columns, ${placeholders} placeholders`);
        assert.equal(args.length, placeholders, `${placeholders} placeholders, ${args.length} args`);
      }
      if (sql.startsWith('SELECT claim_key, claimed_at FROM sportybet_code_claims')) {
        const prefix = args[0].replace(/%$/, '');
        return [[...claims.entries()].filter(([k]) => k.startsWith(prefix))
          .map(([claim_key, claimed_at]) => ({ claim_key, claimed_at }))];
      }
      if (sql.includes('sportybet_code_claims')) {
        if (claims.has(args[0])) return [{ affectedRows: 0 }];
        claims.set(args[0], args[1]); return [{ affectedRows: 1 }];
      }
      if (sql.startsWith('SELECT payload FROM sportybet_codes_state')) {
        return [state ? [{ payload: JSON.stringify(state) }] : []];
      }
      if (sql.includes('sportybet_codes_state')) { state = JSON.parse(args[1]); return [{ affectedRows: 1 }]; }
      throw new Error('unexpected SQL ' + sql);
    },
  };
}

const leg = (i, over = {}) => ({
  fixtureId: `oddspapi:f${i}`, sport: 'soccer', league: 'Premier League',
  home: `Home${i} FC`, away: `Away${i} United`, kickoff: iso(NOW + (6 + i) * H),
  kind: 'prematch', market: 'btts', label: 'Both teams to score: Yes',
  odds: 1.6, probability: 60, bookmaker: 'pinnacle+30', ...over,
});
const event = (i, over = {}) => ({
  eventId: `sr:match:${1000 + i}`, sport: { id: 'sr:sport:1' }, status: 0, banned: false,
  estimateStartTime: NOW + (6 + i) * H, homeTeamName: `Home${i}`, awayTeamName: `Away${i} United`,
  markets: [
    { id: '29', name: 'GG/NG', product: 3, status: 0, specifier: '',
      outcomes: [{ id: '1', desc: 'Yes', isActive: 1, odds: 1.65 }, { id: '2', desc: 'No', isActive: 1, odds: 2.1 }] },
    { id: '18', name: 'Over/Under', product: 3, status: 0, specifier: 'total=2.0',
      outcomes: [{ id: '3', desc: 'Over 2.0', isActive: 1, odds: 1.5 }, { id: '4', desc: 'Under 2.0', isActive: 1, odds: 2.4 }] },
    { id: '18', name: 'Over/Under', product: 3, status: 0, specifier: 'total=2.5',
      outcomes: [{ id: '5', desc: 'Over 2.5', isActive: 1, odds: 1.9 }, { id: '6', desc: 'Under 2.5', isActive: 1, odds: 1.9 }] },
    { id: '10', name: 'Double Chance', product: 3, status: 0, specifier: '',
      outcomes: [{ id: '7', desc: 'Home or Draw', isActive: 1, odds: 1.3 },
        { id: '8', desc: 'Draw or Away', isActive: 1, odds: 1.55 },
        { id: '9', desc: 'Home or Away', isActive: 1, odds: 1.25 }] },
  ], ...over,
});
function fakeClient(events, over = {}) {
  let calls = 0, codes = 0;
  return {
    upstreamCalls: () => calls,
    catalogue: async () => { calls++; return events; },
    event: async id => { calls++; return events.find(e => e.eventId === id); },
    shareSelections: async selections => { calls += 2; codes++;
      return { code: 'CODE' + codes, url: 'https://www.sportybet.com/ng/?c=ng&shareCode=CODE' + codes,
        expiresAt: NOW + 20 * H, odds: selections.map(() => 1.65) }; },
    ...over,
  };
}
const poolOf = n => Array.from({ length: n }, (_, i) => [
  leg(i), leg(i, { market: 'totals', label: 'Over 2.5 goals', odds: 1.9, probability: 52 }),
  leg(i, { market: 'totals', label: 'Under 2.5 goals', odds: 1.9, probability: 48 }),
]).flat();
const run = (pool, client, legs, over = {}) => syncSportyBetCodes(pool,
  { client, now: NOW, sleep: async () => {}, legsLoader: async () => legs, ...over });

test('leg mapping: btts, double chance and totals incl. whole lines; nothing else sneaks in', () => {
  assert.deepEqual(marketFor(legPick(leg(1))), ['29', 'GG/NG', 'Yes']);
  assert.deepEqual(marketFor(legPick(leg(1, { label: 'Both teams to score: No' }))), ['29', 'GG/NG', 'No']);
  for (const [label, outcome] of [['1X double chance (home or draw)', 'Home or Draw'],
    ['X2 double chance (draw or away)', 'Draw or Away'], ['12 double chance (home or away)', 'Home or Away']]) {
    assert.deepEqual(marketFor(legPick(leg(1, { market: 'doublechance', label }))),
      ['10', 'Double Chance', outcome]);
  }
  assert.deepEqual(marketFor(legPick(leg(1, { market: 'totals', label: 'Over 2 goals' }))),
    ['18', 'Over/Under', 'Over 2', 'total=2']);
  assert.deepEqual(marketFor(legPick(leg(1, { market: 'totals', label: 'Under 3.5 goals' }))),
    ['18', 'Over/Under', 'Under 3.5', 'total=3.5']);
  // Straight wins, quarter lines, live legs and unknown labels map nowhere.
  for (const bad of [
    leg(1, { market: 'doublechance', label: '2 double chance' }),
    leg(1, { market: 'doublechance', label: 'Home double chance' }),
    leg(1, { market: '1x2', label: 'Home win' }),
    leg(1, { market: 'totals', label: 'Over 2.75 goals' }),
    leg(1, { market: 'totals', label: 'Over 2.5 goals/points' }),
    leg(1, { kind: 'live' }), leg(1, { sport: 'basketball' }),
    leg(1, { label: 'Both teams to score: Maybe' }),
  ]) assert.equal(legPick(bad), null, JSON.stringify(bad.label));
});

test('a whole totals line matches SportyBet spelling and submits its specifier back', () => {
  const pick = legPick(leg(1, { market: 'totals', label: 'Over 2 goals' }));
  const selection = matchOutcome(event(1), pick, marketFor(pick));
  assert.equal(selection.specifier, 'total=2.0');
  assert.equal(selection.odds, 1.5);
  // A line SportyBet doesn't offer stays unmatched — no nearest-line swap.
  const missing = legPick(leg(1, { market: 'totals', label: 'Under 4 goals' }));
  assert.equal(matchOutcome(event(1), missing, marketFor(missing)), null);
});

test('fixture matching handles club furniture but never merges different clubs', () => {
  const at = NOW + 6 * H;
  const ev = (id, home, away, t = at) => ({ eventId: `sr:match:${id}`, sport: { id: 'sr:sport:1' },
    status: 0, estimateStartTime: t, homeTeamName: home, awayTeamName: away });
  const fixture = (home, away) => ({ home, away, kickoff: iso(at), league: 'X' });
  const catalogue = [ev(1, 'Freiburg', 'Stuttgart'), ev(2, 'Union Berlin', 'Hoffenheim'),
    ev(3, 'Atalanta', 'Napoli'), ev(4, 'Deportivo La Coruna', 'Real Madrid'),
    ev(5, 'Schalke', 'Borussia Monchengladbach'), ev(6, 'Manchester United', 'Arsenal')];
  assert.equal(matchPoolFixture(fixture('SC Freiburg', 'VfB Stuttgart'), catalogue, NOW).eventId, 'sr:match:1');
  assert.equal(matchPoolFixture(fixture('Union Berlin', 'TSG Hoffenheim'), catalogue, NOW).eventId, 'sr:match:2');
  assert.equal(matchPoolFixture(fixture('Atalanta BC', 'SSC Napoli'), catalogue, NOW).eventId, 'sr:match:3');
  assert.equal(matchPoolFixture(fixture('RC Deportivo de A Coruna', 'Real Madrid'), catalogue, NOW).eventId, 'sr:match:4');
  assert.equal(matchPoolFixture(fixture('Schalke 04', 'Borussia Monchengladbach'), catalogue, NOW).eventId, 'sr:match:5');
  // Manchester City is not Manchester United, and a different kickoff is not a match.
  assert.equal(matchPoolFixture(fixture('Manchester City', 'Arsenal'), catalogue, NOW), null);
  assert.equal(matchPoolFixture({ ...fixture('Freiburg', 'Stuttgart'), kickoff: iso(at + 3 * H) }, catalogue, NOW), null);
  assert.notDeepEqual([...teamTokens('Manchester City')], [...teamTokens('Manchester United')]);
  // Two equally good candidates: refuse rather than coin-flip.
  assert.equal(matchPoolFixture(fixture('Freiburg', 'Stuttgart'),
    [ev(7, 'Freiburg', 'Stuttgart'), ev(8, 'Freiburg', 'Stuttgart')], NOW), null);
});

test('sync: pool first, SportyBet odds on coded tickets, success ends the day', async () => {
  const pool = fakePool();
  const events = Array.from({ length: 12 }, (_, i) => event(i));
  // One stored fixture SportyBet doesn't list, one leg it doesn't offer.
  const legs = [...poolOf(12), leg(99), leg(0, { market: 'totals', label: 'Under 4 goals' })];
  const result = await run(pool, fakeClient(events), legs);
  assert.equal(result.ok, true);
  assert.equal(result.storedFixtures, 13);
  assert.equal(result.matchedFixtures, 12);
  assert.equal(result.mismatches.length, 1);
  assert.match(result.mismatches[0].fixture, /Home99/);
  assert.ok(result.droppedLegs.some(d => d.leg === 'Under 4 goals'));
  assert.ok(result.codes >= 4, 'slips and ladder tiers carry codes');
  assert.ok(result.upstreamCalls > 12 && result.upstreamCalls < 60, `paced calls: ${result.upstreamCalls}`);
  const slip = pool.state.codes.slips[0];
  assert.match(slip.bookingCode, /^CODE\d+$/);
  assert.ok(slip.legs.every(l => l.oddsSource === 'SportyBet' && l.odds === 1.65));
  assert.ok(slip.legs.every(l => l.storedOdds !== undefined));
  assert.match(slip.copyText, new RegExp('SportyBet code ' + slip.bookingCode));
  assert.equal(new Set(slip.legs.map(l => l.fixtureId)).size, slip.legs.length);
  assert.ok(slip.combinedOdds >= 3);
  // Same day again: the claim holds, zero new upstream calls.
  let touched = false;
  const again = await run(pool, fakeClient(events, { catalogue: async () => { touched = true; return events; } }), legs);
  assert.equal(again.alreadyRanToday, true);
  assert.equal(touched, false);
  // Reads serve the codes without the internal selection payload.
  const served = applySportyBetCodes(pool.state, { slips: [], note: 'fallback' }, { now: NOW + H });
  assert.equal(served.codes.status, 'live');
  assert.equal(served.slips[0].legs[0].sporty, undefined);
});

test('19411 stops the whole sync, caches the failure and keeps last good codes', async () => {
  const pool = fakePool();
  const events = Array.from({ length: 12 }, (_, i) => event(i));
  await run(pool, fakeClient(events), poolOf(12));
  const good = pool.state.codes;
  pool.claims.clear(); // tomorrow: fresh claim, and the good codes are yesterday's
  pool.state.codes.date = '2026-12-19';
  const limited = Object.assign(new Error('SportyBet rate limit exceeded; backing off 10 minutes.'),
    { code: 'SPORTYBET_RATE_LIMITED', status: 429 });
  let eventCalls = 0;
  const client = fakeClient(events, { event: async id => { eventCalls++; if (eventCalls === 3) throw limited;
    return events.find(e => e.eventId === id); } });
  const result = await run(pool, client, poolOf(12));
  assert.equal(result.ok, false);
  assert.equal(result.rateLimited, true);
  assert.equal(eventCalls, 3, 'no calls after the 19411');
  assert.equal(pool.state.codes.generatedAt, good.generatedAt, 'real codes survive a failed run');
  assert.match(pool.state.lastFailure.backoffUntil, /2026-12-20T23:00:00/); // next Lagos midnight
  assert.match(pool.state.lastFailure.message, /won't call it again today/);
});

test('a ticket whose code fails keeps its selections and the reason', async () => {
  const pool = fakePool();
  const events = Array.from({ length: 12 }, (_, i) => event(i));
  let shares = 0;
  const client = fakeClient(events, { shareSelections: async selections => {
    shares++;
    if (shares === 1) throw new Error('SportyBet could not reserve this slip. One or more selections may have closed.');
    return { code: 'OK' + shares, url: 'https://www.sportybet.com/ng/?shareCode=OK' + shares,
      expiresAt: NOW + 20 * H, odds: selections.map(() => 1.65) };
  } });
  const result = await run(pool, client, poolOf(12));
  assert.equal(result.ok, true);
  const failed = pool.state.codes.slips.find(s => !s.bookingCode);
  assert.ok(failed, 'the failed slip is still shown');
  assert.match(failed.codeError, /could not reserve/);
  assert.ok(failed.legs.length >= 5);
  assert.match(failed.copyText, /no verified SportyBet code/);
});

test('expired codes and kicked-off games are never presented as usable', async () => {
  const pool = fakePool();
  const events = Array.from({ length: 12 }, (_, i) => event(i));
  await run(pool, fakeClient(events), poolOf(12));
  const codes = pool.state.codes;
  // Past SportyBet's deadline, before the earliest kickoff on a late slip:
  // force the shapes directly so the test doesn't depend on slip layout.
  const late = { ...codes, slips: [{ ...codes.slips[0],
      legs: codes.slips[0].legs.map(l => ({ ...l, kickoff: iso(NOW + 30 * H) })) }],
    ladder: codes.ladder.map(t => t.unavailable ? t
      : { ...t, legs: t.legs.map(l => ({ ...l, kickoff: iso(NOW + 30 * H) })) }) };
  const expired = sanitizeCodes(late, NOW + 21 * H); // deadline was NOW+20h
  assert.equal(expired.slips[0].bookingCode, null);
  assert.match(expired.slips[0].codeError, /expired/);
  assert.ok(expired.slips[0].legs.length >= 5, 'selections stay');
  // Every game kicked off: nothing usable, fallback takes over with a reason.
  assert.equal(sanitizeCodes(codes, NOW + 48 * H), null);
  const served = applySportyBetCodes(pool.state,
    { slips: [{ id: 'safer' }], note: 'stored pool note' }, { now: NOW + 48 * H });
  assert.equal(served.codes.status, 'fallback');
  assert.match(served.note, /expired or their games have kicked off/);
  // No sync yet at all.
  assert.equal(applySportyBetCodes({}, { slips: [], note: 'n' }, { now: NOW }).codes.reason,
    'No code sync has run yet');
});

test('the code sync has its own switch, separate from SPORTYBET_AUTOMATION', async () => {
  assert.equal(bookingCodesEnabled({}), true);
  assert.equal(bookingCodesEnabled({ SPORTYBET_BOOKING_CODES: 'off' }), false);
  assert.equal(bookingCodesEnabled({ SPORTYBET_AUTOMATION: 'off' }), true);
  let touched = false;
  const result = await syncSportyBetCodes(fakePool(), { now: NOW, enabled: false,
    client: fakeClient([], { catalogue: async () => { touched = true; return []; } }) });
  assert.equal(result.ran, false);
  assert.equal(touched, false);
});

const limitedError = () => Object.assign(
  new Error('SportyBet rate limit exceeded; backing off 10 minutes.'),
  { code: 'SPORTYBET_RATE_LIMITED', status: 429 });

test('the 14:14 WAT claim row from PR #61 reads as attempt 1, and its 19411 ends the day', async () => {
  const pool = fakePool();
  // Exactly what production holds: the original key shape, claimed at
  // 14:14 WAT on 2026-12-20, plus the cached rate-limit failure. No
  // CODE_SYNC_VERSION bump, no migration.
  pool.claims.set('2026-12-20:v1', new Date('2026-12-20T13:14:00Z'));
  pool.setState({ lastFailure: { at: '2026-12-20T13:14:00.000Z', date: '2026-12-20',
      message: "SportyBet rate-limited the code sync (19411), so Voltron stopped and won't call it again today.",
      rateLimited: true, upstreamCalls: 1, backoffUntil: '2026-12-20T23:00:00.000Z' },
    lastAttempt: { storedFixtures: 37 } });
  let touched = false;
  const client = fakeClient([], { catalogue: async () => { touched = true; return []; } });
  // 16:30 WAT, well past a two-hour gap: still refused, because a rate
  // limit isn't a transient failure to retry around.
  const refused = await run(pool, client, poolOf(12), { now: Date.parse('2026-12-20T15:30:00Z') });
  assert.equal(refused.ran, false);
  assert.equal(refused.upstreamCalls, 0);
  assert.equal(touched, false, 'a refusal makes no SportyBet call');
  assert.equal(refused.attemptsUsed, 1);
  assert.equal(refused.maxAttempts, 4);
  assert.equal(refused.syncStatus.status, 'rate-limited');
  assert.equal(refused.nextAttemptAt, '2026-12-20T23:00:00.000Z'); // 21 Dec 00:00 WAT
  assert.match(refused.reason, /Attempt 1 of 4 ran at 20 Dec, 14:14 WAT/);
  assert.match(refused.reason, /19411/);
  assert.match(refused.reason, /Next attempt: 21 Dec, 00:00 WAT/);
  assert.deepEqual([...pool.claims.keys()], ['2026-12-20:v1'], 'no second claim was taken');
  // The Bookings fallback carries the same wording the claim enforces.
  const served = applySportyBetCodes(
    { ...pool.state, claimRows: [{ claim_key: '2026-12-20:v1', claimed_at: new Date('2026-12-20T13:14:00Z') }] },
    { slips: [{ id: 'safer' }], note: 'stored pool note' }, { now: Date.parse('2026-12-20T15:30:00Z') });
  assert.equal(served.codes.syncStatus.attemptsUsed, 1);
  assert.match(served.codes.syncStatus.message, /won't call SportyBet again today/);
  assert.match(served.note, /copyable selections/);
  // Tomorrow opens fresh: yesterday's rows and failure don't carry over.
  const tomorrow = codeSyncStatus(pool.state,
    [{ claim_key: '2026-12-20:v1', claimed_at: new Date('2026-12-20T13:14:00Z') }],
    Date.parse('2026-12-21T06:35:00Z')); // 07:35 WAT
  assert.equal(tomorrow.eligible, true);
  assert.equal(tomorrow.attemptsUsed, 0);
});

test('a failure that was not a rate limit waits two hours, and the day caps at four attempts', async () => {
  const pool = fakePool();
  let catalogueCalls = 0;
  const client = fakeClient([], { catalogue: async () => { catalogueCalls++; throw new Error('SportyBet returned 503.'); } });
  const at = hours => run(pool, client, poolOf(12), { now: NOW + hours * H });
  const first = await at(0);
  assert.equal(first.ok, false);
  assert.equal(first.attempt, 1);
  assert.equal(first.nextAttemptAt, new Date(NOW + 2 * H).toISOString());
  const tooSoon = await at(1);
  assert.equal(tooSoon.ran, false);
  assert.equal(tooSoon.upstreamCalls, 0);
  assert.equal(tooSoon.syncStatus.status, 'waiting');
  assert.equal(catalogueCalls, 1, 'the gap refusal made no upstream call');
  assert.equal((await at(2)).attempt, 2);
  assert.equal((await at(4)).attempt, 3);
  const fourth = await at(6);
  assert.equal(fourth.attempt, 4);
  assert.equal(fourth.nextAttemptAt, '2026-12-20T23:00:00.000Z', 'cap sends the next attempt to tomorrow');
  const capped = await at(9);
  assert.equal(capped.ran, false);
  assert.equal(capped.syncStatus.status, 'cap-reached');
  assert.equal(capped.attemptsUsed, 4);
  assert.equal(catalogueCalls, 4);
  assert.deepEqual([...pool.claims.keys()],
    ['2026-12-20:v1', '2026-12-20:v1:a2', '2026-12-20:v1:a3', '2026-12-20:v1:a4']);
  // Poking the route every hour all day can't beat the claim.
  for (let h = 10; h < 15; h++) assert.equal((await at(h)).ran, false);
  assert.equal(catalogueCalls, 4);
});

test('success ends the day, and claim parsing ignores other days and versions', async () => {
  const pool = fakePool();
  const events = Array.from({ length: 12 }, (_, i) => event(i));
  const ok = await run(pool, fakeClient(events), poolOf(12));
  assert.equal(ok.ok, true);
  assert.equal(ok.attempt, 1);
  assert.equal(ok.syncStatus.status, 'succeeded');
  let touched = false;
  const later = await run(pool, fakeClient(events,
    { catalogue: async () => { touched = true; return events; } }), poolOf(12), { now: NOW + 5 * H });
  assert.equal(later.ran, false);
  assert.equal(later.syncStatus.status, 'succeeded');
  assert.equal(later.nextAttemptAt, '2026-12-20T23:00:00.000Z');
  assert.equal(touched, false);
  const rows = [
    { claim_key: '2026-12-20:v1:a2', claimed_at: '2026-12-20 09:30:00.000' },
    { claim_key: '2026-12-20:v1', claimed_at: new Date(NOW) },
    { claim_key: '2026-12-19:v1:a4', claimed_at: new Date(NOW) },
    { claim_key: '2026-12-20:v2:a3', claimed_at: new Date(NOW) },
    { claim_key: '2026-12-20:v1:ax', claimed_at: new Date(NOW) },
    null, { claim_key: '2026-12-20:v1:a3', claimed_at: 'not a date' },
  ];
  assert.deepEqual(parseClaimRows(rows, '2026-12-20').map(c => c.attempt), [1, 2]);
});

test('a 19411 partway through codes still ends the day, and no call follows it', async () => {
  const pool = fakePool();
  const events = Array.from({ length: 12 }, (_, i) => event(i));
  let catalogueCalls = 0;
  const client = fakeClient(events, {
    catalogue: async () => { catalogueCalls++; throw limitedError(); } });
  const failed = await run(pool, client, poolOf(12));
  assert.equal(failed.rateLimited, true);
  assert.equal(failed.attempt, 1);
  assert.equal(failed.syncStatus.status, 'rate-limited');
  assert.equal((await run(pool, client, poolOf(12), { now: NOW + 3 * H })).ran, false);
  assert.equal(catalogueCalls, 1);
});

test('code attempts before 07:00 WAT spend nothing (timing-abuse guard)', async () => {
  const result = await syncSportyBetCodes(fakePool(), {
    now: Date.parse('2026-12-22T02:00:00Z'), // 03:00 WAT
    client: { upstreamCalls: () => 0 },
    legsLoader: async () => { throw new Error('must not load'); },
  });
  assert.equal(result.ran, false);
  assert.equal(result.upstreamCalls, 0);
  assert.match(result.reason, /07:00 WAT/);
});
