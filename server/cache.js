// Shared cache: Redis (Upstash REST, as provisioned by Vercel Marketplace)
// when UPSTASH_REDIS_REST_URL/TOKEN or KV_REST_API_URL/TOKEN are set, with an
// in-memory fallback so local dev and unprovisioned deploys still work.
// Features: TTL, stale-if-error, in-flight dedupe so a burst of requests
// triggers one upstream call instead of a stampede, and optional shared
// failure backoff: after a loader fails, no instance retries upstream for
// failureSeconds. That matters when the upstream rate-limits us and warns
// that constant refreshing extends the timeout (SportyBet bizCode 19411) —
// without it, every poll from every instance is a fresh upstream call while
// no stale copy exists yet.

const redisUrl = () => process.env.UPSTASH_REDIS_REST_URL || process.env.KV_REST_API_URL || null;
const redisToken = () => process.env.UPSTASH_REDIS_REST_TOKEN || process.env.KV_REST_API_TOKEN || null;
export const redisConfigured = () => Boolean(redisUrl() && redisToken());

const memory = new Map();
const inFlight = new Map();

async function redis(command) {
  const res = await fetch(redisUrl(), {
    method: 'POST',
    headers: { Authorization: `Bearer ${redisToken()}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(command),
    signal: AbortSignal.timeout(3000),
  });
  if (!res.ok) throw new Error(`Redis ${res.status}`);
  return (await res.json()).result;
}

export async function cacheGet(key) {
  // Memory first: a warm instance should not pay a Redis round-trip per
  // request. Redis is the shared layer across instances and cold starts.
  const entry = memory.get(key);
  if (entry && entry.expires > Date.now()) return entry.value;
  if (entry) memory.delete(key);
  if (redisConfigured()) {
    try {
      const raw = await redis(['GET', 'voltron:' + key]);
      if (!raw) return null;
      const value = JSON.parse(raw);
      memory.set(key, { value, expires: Date.now() + 15000 });
      return value;
    } catch { return null; }
  }
  return null;
}

export async function cacheSet(key, value, ttlSeconds) {
  memory.set(key, { value, expires: Date.now() + ttlSeconds * 1000 });
  if (memory.size > 500) memory.delete(memory.keys().next().value);
  if (redisConfigured()) {
    try { await redis(['SET', 'voltron:' + key, JSON.stringify(value), 'EX', ttlSeconds]); }
    catch { /* memory copy still serves this instance */ }
  }
}

// loader() -> value. Fresh for ttlSeconds; on loader failure, a stale copy
// (kept staleSeconds) is served instead of an error when one exists. With
// failureSeconds > 0 the failure itself is cached (shared via Redis), so
// callers get the stale copy or the same error without touching upstream
// again until the backoff expires.
export async function cached(key, { ttlSeconds = 60, staleSeconds = 600, failureSeconds = 0 } = {}, loader) {
  const fresh = await cacheGet('fresh:' + key);
  if (fresh != null) return fresh;
  if (failureSeconds > 0) {
    const failure = await cacheGet('fail:' + key);
    if (failure != null) {
      const stale = await cacheGet('stale:' + key);
      if (stale != null) return stale;
      throw Object.assign(new Error(failure.message || 'Upstream temporarily unavailable.'),
        { status: failure.status || 502 });
    }
  }
  if (inFlight.has(key)) return inFlight.get(key);
  const work = (async () => {
    try {
      const value = await loader();
      await cacheSet('fresh:' + key, value, ttlSeconds);
      await cacheSet('stale:' + key, value, staleSeconds);
      return value;
    } catch (error) {
      if (failureSeconds > 0) {
        await cacheSet('fail:' + key,
          { message: error.message, status: error.status || 502 }, failureSeconds);
      }
      const stale = await cacheGet('stale:' + key);
      if (stale != null) return stale;
      throw error;
    } finally { inFlight.delete(key); }
  })();
  inFlight.set(key, work);
  return work;
}
