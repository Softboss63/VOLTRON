import test from 'node:test';
import assert from 'node:assert/strict';
import { cached, cacheGet, cacheSet, redisConfigured } from './cache.js';

test('cache dedupes in-flight loads and serves fresh copies', async () => {
  let calls = 0;
  const loader = async () => { calls++; await new Promise(r => setTimeout(r, 20)); return { n: calls }; };
  const [a, b] = await Promise.all([
    cached('test:dedupe', { ttlSeconds: 60 }, loader),
    cached('test:dedupe', { ttlSeconds: 60 }, loader),
  ]);
  assert.equal(calls, 1);
  assert.deepEqual(a, b);
  assert.deepEqual(await cached('test:dedupe', { ttlSeconds: 60 }, loader), { n: 1 });
  assert.equal(calls, 1);
});

test('cache serves stale copy when the loader fails', async () => {
  await cacheSet('stale:test:board', { fixtures: [1] }, 600);
  const value = await cached('test:board', { ttlSeconds: 60, staleSeconds: 600 },
    async () => { throw Object.assign(new Error('rate limited'), { status: 502 }); });
  assert.deepEqual(value, { fixtures: [1] });
  assert.deepEqual(await cacheGet('stale:test:board'), { fixtures: [1] });
  assert.equal(redisConfigured(), Boolean(process.env.UPSTASH_REDIS_REST_URL || process.env.KV_REST_API_URL));
});
