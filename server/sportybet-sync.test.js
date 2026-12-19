import test from 'node:test';
import assert from 'node:assert/strict';
import { gatedSportyBet, nextRefreshAt, SYNC_SECONDS, sportyBetPaused } from './sportybet-sync.js';

test('sportybet gate: identical calls hit upstream once per 10 minutes', { skip: sportyBetPaused() }, async () => {
  let calls = 0;
  const client = {
    live: async () => { calls++; return { fixtures: [{ id: calls }], fetchedAt: new Date().toISOString() }; },
    check: async code => { calls++; return { code, status: 'pending' }; },
  };
  const gated = gatedSportyBet(client, { enabled: true });
  const a = await gated.live(); const b = await gated.live();
  assert.deepEqual(a, b);
  await gated.check('ABC123', 1000); await gated.check('ABC123', 1000);
  assert.equal(calls, 2);
  assert.equal(SYNC_SECONDS, 600);
  const next = Date.parse(nextRefreshAt(Date.now() - 3600000));
  assert.ok(next > Date.now() && next - Date.now() <= 600000);
});

import { sportyBetAutomationEnabled } from './sportybet-sync.js';
test('sportybet automation off by default: gate makes zero upstream calls', async () => {
  assert.equal(sportyBetAutomationEnabled({}), false);
  assert.equal(sportyBetAutomationEnabled({ SPORTYBET_AUTOMATION: 'off' }), false);
  assert.equal(sportyBetAutomationEnabled({ SPORTYBET_AUTOMATION: 'on' }), true);
  let calls = 0;
  const client = { live: async () => { calls++; }, daily: async () => { calls++; },
    book: async () => { calls++; }, check: async () => { calls++; } };
  const off = gatedSportyBet(client, { enabled: false });
  await assert.rejects(off.live(), e => e.code === 'SPORTYBET_AUTOMATION_OFF');
  await assert.rejects(off.daily('2026-12-19'), e => e.code === 'SPORTYBET_AUTOMATION_OFF');
  await assert.rejects(off.book([{ id: 1 }]), e => e.code === 'SPORTYBET_AUTOMATION_OFF');
  assert.equal(calls, 0);
});
