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
// Frankin turned SportyBet automation OFF on 2026-12-19 until SportyBet
// grants official API access: no upstream SportyBet calls at all (boards,
// booking scans, staking attempts, settlement checks), so the GitHub Actions
// sync exits cleanly and stops sending routine failure mail. Voltron instead
// offers daily manual bet slips from the licensed bridge. THE switch to bring
// it all back when access lands: set SPORTYBET_AUTOMATION=on in Vercel
// Production AND as a GitHub Actions variable/secret env, then redeploy.
export const sportyBetAutomationEnabled = (env = process.env) =>
  String(env.SPORTYBET_AUTOMATION || '').toLowerCase() === 'on';
export const SPORTYBET_OFF_REASON =
  'The old SportyBet boards, booking scans and staking are off. Voltron still makes a real SportyBet booking code for each daily slip and ladder ticket below, and you review the ticket and place any bet yourself.';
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

export function gatedSportyBet(client, { snapshots = null, enabled = sportyBetAutomationEnabled() } = {}) {
  const gate = (method, cacheKey, loader) => {
    if (!enabled) {
      const error = new Error(SPORTYBET_OFF_REASON);
      error.status = 503; error.code = 'SPORTYBET_AUTOMATION_OFF';
      return Promise.reject(error);
    }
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
    // Raw primitives the daily code sync uses on its own client, behind its
    // own once-a-day claim (server/sportybet-codes.js). Through this gate
    // they obey the same switch as everything else, so spreading the client
    // can never become a side door around SPORTYBET_AUTOMATION.
    catalogue: (...args) => gate('catalogue', keyFor('catalogue', args), () => client.catalogue(...args)),
    event: eventId => gate('event', keyFor('event', [eventId]), () => client.event(eventId)),
    shareSelections: selections => enabled ? client.shareSelections(selections)
      : gate('shareSelections', 'never', () => client.shareSelections(selections)),
  };
}
