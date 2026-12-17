import test from 'node:test';
import assert from 'node:assert/strict';
import { gatedSportyBet, nextRefreshAt, SYNC_SECONDS, sportyBetPaused } from './sportybet-sync.js';

test('sportybet gate: identical calls hit upstream once per 10 minutes', { skip: sportyBetPaused() }, async () => {
  let calls = 0;
  const client = {
    live: async () => { calls++; return { fixtures: [{ id: calls }], fetchedAt: new Date().toISOString() }; },
    check: async code => { calls++; return { code, status: 'pending' }; },
  };
  const gated = gatedSportyBet(client);
  const a = await gated.live(); const b = await gated.live();
  assert.deepEqual(a, b);
  await gated.check('ABC123', 1000); await gated.check('ABC123', 1000);
  assert.equal(calls, 2);
  assert.equal(SYNC_SECONDS, 600);
  const next = Date.parse(nextRefreshAt(Date.now() - 3600000));
  assert.ok(next > Date.now() && next - Date.now() <= 600000);
});
