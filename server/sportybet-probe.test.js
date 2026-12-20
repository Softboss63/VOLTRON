import test from 'node:test';
import assert from 'node:assert/strict';
import { probeSportyBetAccess } from './sportybet.js';

const answer = (status, body) => async url => {
  answer.url = String(url);
  return { ok: status >= 200 && status < 300, status, json: async () => body };
};

test('access probe: one catalogue call, real fixtures reported as reachable', async () => {
  let calls = 0;
  const fetcher = async url => { calls++; return answer(200, { bizCode: 10000, message: 'success',
    data: { totalNum: 412, tournaments: [{ events: [{}, {}] }, { events: [{}] }] } })(url); };
  const probe = await probeSportyBetAccess({ fetcher, now: () => Date.parse('2026-12-20T13:00:00Z') });
  assert.equal(calls, 1);
  assert.match(answer.url, /factsCenter\/pcUpcomingEvents/);
  assert.match(answer.url, /pageNum=1/);
  assert.deepEqual(probe, { checkedAt: '2026-12-20T13:00:00.000Z', reachable: true, rateLimited: false,
    httpStatus: 200, bizCode: 10000, message: 'success', fixtures: 3, totalNum: 412 });
});

test('access probe: 19411 comes back as evidence, never retried or dressed up', async () => {
  let calls = 0;
  const fetcher = async url => { calls++; return answer(200, { bizCode: 19411, message: 'Rate limit exceeded' })(url); };
  const probe = await probeSportyBetAccess({ fetcher });
  assert.equal(calls, 1);
  assert.equal(probe.reachable, false);
  assert.equal(probe.rateLimited, true);
  assert.equal(probe.bizCode, 19411);
  assert.equal(probe.message, 'Rate limit exceeded');
  assert.equal(probe.fixtures, null);
});

test('access probe: a network failure is reported, not thrown as a page error', async () => {
  const probe = await probeSportyBetAccess({ fetcher: async () => { throw Object.assign(new Error('x'), { name: 'TimeoutError' }); } });
  assert.equal(probe.reachable, false);
  assert.equal(probe.rateLimited, false);
  assert.match(probe.message, /TimeoutError/);
});
