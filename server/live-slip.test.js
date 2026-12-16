import test from 'node:test';
import assert from 'node:assert/strict';
import { bookableLiveMarkets, createSportyBetBooking } from './sportybet.js';
import { predictInPlay } from './inplay-model.js';
import { liveSnapshot } from './sporty-live.js';

for (const sport of ['soccer', 'basketball']) {
  test(sport + ' live estimates map to exact, unsettled regulation markets', async () => {
    const now = Date.now();
    const soccer = sport === 'soccer';
    const fixture = { id: 'sportybet:sr:match:1', sport, state: 'in', league: 'Euro',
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
      assert.equal((await booking.book([pick])).selections[0].id, estimate.id);
      market.specifier = 'total=999.5';
      await assert.rejects(booking.book([pick]), /does not currently offer/);
      estimate.settled = true;
      assert.ok(!bookableLiveMarkets(fixture, prediction).some(p => p.id === estimate.id));
    }
  });
}
