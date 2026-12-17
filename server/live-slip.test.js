import test from 'node:test';
import assert from 'node:assert/strict';
import { bookableLiveMarkets, createSportyBetBooking } from './sportybet.js';
import { predictInPlay } from './inplay-model.js';
import { liveSnapshot } from './sporty-live.js';

for (const sport of ['soccer', 'basketball']) {
  test(sport + ' live estimates map to exact, unsettled regulation markets', async () => {
    const now = Date.now();
    const soccer = sport === 'soccer';
    const fixture = { id: 'sportybet:sr:match:1', providerId: 'sr:match:1', sport, state: 'in', league: 'Euro',
      home: 'Alpha', away: 'Beta', homeScore: soccer ? 1 : 40, awayScore: soccer ? 0 : 39,
      period: soccer ? 'H2' : 'Q2', clock: soccer ? '60:00' : '18:00',
      kickoff: new Date(now - 3600000).toISOString(), observedAt: new Date(now).toISOString() };
    const prediction = predictInPlay(liveSnapshot(fixture), null, now);
    const picks = bookableLiveMarkets(fixture, prediction);
    const estimates = prediction.markets.filter(m => m.category === 'totals' || m.id.endsWith(':btts'));
    assert.ok(estimates.length >= 2);
    for (const estimate of estimates) {
      assert.ok(picks.some(p => p.id === estimate.id));
      const btts = estimate.id.endsWith(':btts');
      const line = estimate.label.split(' ')[1];
      const market = { id: btts ? '29' : '18', name: btts ? 'GG/NG' : 'Over/Under',
        specifier: btts ? '' : 'total=' + line, product: 1, status: 0,
        outcomes: [{ desc: btts ? 'Yes' : estimate.label.split(' ').slice(0, 2).join(' '), id: '2', odds: '1.8', isActive: 1 }] };
      const event = { eventId: 'sr:match:1', sport: { id: soccer ? 'sr:sport:1' : 'sr:sport:2' },
        homeTeamName: 'Alpha', awayTeamName: 'Beta', estimateStartTime: Date.parse(fixture.kickoff),
        status: 1, markets: [market] };
      const pick = { ...estimate, ...fixture, id: estimate.id, fixtureId: fixture.id, kind: 'live' };
      const booking = createSportyBetBooking({ now: () => now, fetcher: async (url, options) => {
        if (options.body) assert.deepEqual(JSON.parse(options.body).selections, [
          { eventId: event.eventId, marketId: market.id, specifier: market.specifier, outcomeId: '2' },
        ]);
        const data = url.pathname.endsWith('/liveOrPrematchEvents') ? [{ events: [event] }]
          : url.pathname.endsWith('/event') ? event
          : { shareCode: 'TEST01', outcomes: [event], unavailableOutcomes: [], deadline: now + 60000 };
        return { ok: true, json: async () => ({ bizCode: 10000, data }) };
      } });
      assert.deepEqual(await booking.liveOdds(fixture), { [estimate.id]: 1.8 });
      assert.equal((await booking.book([pick])).selections[0].id, estimate.id);
      market.specifier = 'total=999.5';
      await assert.rejects(booking.book([pick]), /does not currently offer/);
      estimate.settled = true;
      assert.ok(!bookableLiveMarkets(fixture, prediction).some(p => p.id === estimate.id));
    }
  });
}

test('live prices ignore suspended, duplicate, overtime and wrong-fixture offers and share requests', async () => {
  const fixture = { id: 'sportybet:sr:match:1', providerId: 'sr:match:1', sport: 'basketball',
    home: 'Alpha', away: 'Beta', kickoff: '2026-12-16T10:00:00Z' };
  const market = { id: '18', product: 1, status: 0, name: 'Over/Under', specifier: 'total=165.5',
    outcomes: [{ id: '1', desc: 'Under 165.5', odds: '1.91', isActive: 1 }] };
  const event = { eventId: fixture.providerId, sport: { id: 'sr:sport:2' }, homeTeamName: 'Alpha',
    awayTeamName: 'Beta', estimateStartTime: Date.parse(fixture.kickoff), status: 1, markets: [market] };
  let calls = 0, time = 0;
  const provider = createSportyBetBooking({ now: () => time, fetcher: async () => {
    calls++;
    return { ok: true, json: async () => ({ bizCode: 10000, data: structuredClone(event) }) };
  } });
  const results = await Promise.all([provider.liveOdds(fixture), provider.liveOdds(fixture)]);
  assert.equal(calls, 1);
  assert.deepEqual(results[0], { [fixture.id + ':live:under165.5']: 1.91 });
  for (const markets of [[market, market], [{ ...market, banned: true }], [{ ...market, id: '225' }],
    [{ ...market, outcomes: [{ ...market.outcomes[0], isActive: 0 }] }]]) {
    time += 16000;
    event.markets = markets;
    assert.deepEqual(await provider.liveOdds(fixture), {});
  }
  event.markets = [market];
  event.eventId = 'sr:match:2';
  time += 16000;
  assert.deepEqual(await provider.liveOdds(fixture), {});
});

test('live board survives one sport failing upstream', async () => {
  const now = Date.now();
  const event = { eventId: 'sr:match:9', sport: { id: 'sr:sport:1' },
    homeTeamName: 'Alpha', awayTeamName: 'Beta', estimateStartTime: now - 3600000,
    status: 1, matchStatus: 'H2', setScore: '1:0', markets: [] };
  const booking = createSportyBetBooking({ now: () => now, fetcher: async url => {
    const basketball = url.searchParams.get('sportId') === 'sr:sport:2';
    return { ok: true, status: 200, json: async () => basketball
      ? { bizCode: 19411, message: 'no live basketball', data: null }
      : { bizCode: 10000, data: [{ events: [event] }] } };
  } });
  const board = await booking.live();
  assert.equal(board.fixtures.length, 1);
  assert.equal(board.fixtures[0].home, 'Alpha');
  assert.deepEqual(board.errors, ['basketball unavailable']);
});

test('rate limit circuit breaker: one 19411 stops all further upstream calls', async () => {
  let calls = 0;
  const booking = createSportyBetBooking({ fetcher: async () => {
    calls++;
    return { ok: true, status: 200,
      json: async () => ({ bizCode: 19411, message: 'Rate limit exceeded.' }) };
  } });
  await booking.live().catch(() => {}); // both sports may race the first 19411
  const afterFirst = calls;
  assert.ok(afterFirst <= 2);
  await assert.rejects(() => booking.daily('2026-12-17'), /backing off/i);
  await assert.rejects(() => booking.check('ABC123', 1000), /backing off/i);
  assert.equal(calls, afterFirst);
});
