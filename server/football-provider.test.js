import { test } from 'node:test';
import assert from 'node:assert/strict';
import { allowedMarkets } from './football-provider.js';
const fixture = { id: '1', home: 'Home', away: 'Away' };
test('only permitted markets are mapped, without fabricated total confidence', () => {
  const markets = allowedMarkets(fixture, { winner: { name: 'Home' }, percent: { home: '50%', draw: '30%', away: '20%' }, under_over: '-2.5' });
  assert.deepEqual(markets.map(m => m.category), ['draw','double-chance','double-chance','totals']);
  assert.equal(markets[1].probability, 80);
  assert.equal(markets[3].label, 'Under 2.5 goals');
  assert.equal(markets[3].probability, null);
});
test('missing predictions never become fake probabilities', () => {
  assert.deepEqual(allowedMarkets(fixture, null), []);
  assert.deepEqual(allowedMarkets(fixture, { percent: { draw: 'invalid' } }), []);
});
test('invalid probability totals do not generate double chance', () => {
  const markets = allowedMarkets(fixture, { percent: { home: '90%', away: '90%', draw: '20%' } });
  assert.equal(markets.filter(m => m.category === 'double-chance').length, 0);
});
