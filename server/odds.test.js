import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fairMarket, expectedReturn } from './odds.js';
test('removes proportional margin from complete market', () => {
  const m = fairMarket([1.9, 1.9]);
  assert.deepEqual(m.probabilities, [0.5, 0.5]);
  assert.ok(m.overround > 0);
  assert.equal(expectedReturn(0.5, 2), 0);
  assert.throws(() => fairMarket([0, 2]));
});
