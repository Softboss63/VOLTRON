// One SportyBet sync every ten minutes, everywhere. Every upstream call —
// fixture boards, booking-code verification, ticket status, live odds —
// goes through this gate: identical calls inside a 10-minute window are
// served from Redis/memory (boards also persist in TiDB snapshots), and
// failures back off for the full window instead of being retried by polls.
import { createHash } from 'node:crypto';
import { cached } from './cache.js';

export const SYNC_SECONDS = 600;
// Frankin paused all SportyBet API calls for 7 hours on 2026-12-17 22:24
// WAT to let the rate-limit timeout fully expire. Until this instant the
// gate makes zero upstream calls; the site serves saved snapshots.
export const PAUSED_UNTIL = Date.parse('2026-12-18T04:24:25Z'); // 05:24 WAT
export const sportyBetPaused = (now = Date.now()) => now < PAUSED_UNTIL;
export const SYNC_MS = SYNC_SECONDS * 1000;
export const nextRefreshAt = (from = Date.now()) => {
  // A stale snapshot's window already passed; the next sync is the next
  // 10-minute boundary from now, never in the past.
  const base = Math.max(from, Date.now());
  return new Date(Math.ceil((base + 1) / SYNC_MS) * SYNC_MS).toISOString();
};

const keyFor = (method, args) =>
  'sportybet:' + method + ':' + createHash('sha256')
    .update(JSON.stringify(args)).digest('hex').slice(0, 24);

export function gatedSportyBet(client, { snapshots = null } = {}) {
  const gate = (method, cacheKey, loader) => {
    if (sportyBetPaused()) {
      const error = new Error('SportyBet calls paused until 05:24 WAT to clear the rate limit.');
      error.status = 429; error.code = 'SPORTYBET_PAUSED';
      return Promise.reject(error);
    }
    return cached(cacheKey,
    { ttlSeconds: SYNC_SECONDS, staleSeconds: 3600, failureSeconds: SYNC_SECONDS }, loader);
  };
  return {
    ...client,
    daily: date => gate('daily', 'board:' + date, async () => {
      const board = await client.daily(date);
      await snapshots?.save('board:' + date, board).catch(() => {});
      return board;
    }),
    live: () => gate('live', 'board:live', async () => {
      const board = await client.live();
      await snapshots?.save('board:live', board).catch(() => {});
      return board;
    }),
    book: picks => gate('book', keyFor('book', picks.map(p => p.id || p)), () => client.book(picks)),
    check: (code, stake) => gate('check', keyFor('check', [code, stake]), () => client.check(code, stake)),
    inspect: code => gate('inspect', keyFor('inspect', [code]), () => client.inspect(code)),
    liveOdds: fixture => gate('liveOdds', keyFor('liveOdds', [fixture.id]), () => client.liveOdds(fixture)),
  };
}
