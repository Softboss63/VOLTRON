// Voltron feed worker: the permanent fix for SportyBet rate-limiting
// Vercel's shared egress IPs. Run this one small process anywhere with its
// own IP (Railway, Render, Fly.io, a VPS). It polls SportyBet politely —
// live and pre-match boards every 10 minutes, ticket status every 10, backoff on
// failure — and writes each board to TiDB board_snapshots and the Redis
// cache. The Vercel app then serves fresh snapshots without calling
// SportyBet at all. No SportyBet login is used or needed; this is the same
// public feed the site already reads.
//
// Env: TIDB_* (or DB_*) required; KV_REST_API_* / UPSTASH_* optional.
// WORKER_DRY_RUN=1 fetches and reports without writing anywhere.
import 'dotenv/config';
import { createDatabasePool } from './database.js';
import { createSportyBetBooking } from './sportybet.js';
import { createBoardSnapshots } from './board-snapshots.js';
import { cacheSet } from './cache.js';
import { today } from './live-feed.js';

const dryRun = process.env.WORKER_DRY_RUN === '1';
const liveMs = Number(process.env.WORKER_LIVE_MS || 10 * 60000);
const dailyMs = Number(process.env.WORKER_DAILY_MS || 10 * 60000);

export function backoffMs(failures) {
  return Math.min(30 * 60000, 2 * 60000 * 2 ** Math.max(0, failures - 1));
}

export async function runCycle({ sportyBet, snapshots, kind, date = today(), dry = dryRun }) {
  const board = kind === 'live' ? await sportyBet.live() : await sportyBet.daily(date);
  const key = kind === 'live' ? 'board:live' : 'board:' + date;
  if (!dry) {
    await snapshots.save(key, board);
    await cacheSet('fresh:' + key, board, 600).catch(() => {});
    await cacheSet('stale:' + key, board, 3600).catch(() => {});
  }
  return { key, fixtures: board.fixtures.length, errors: board.errors || [] };
}

async function loop(kind, intervalMs, deps) {
  let failures = 0;
  for (;;) {
    try {
      const result = await runCycle({ ...deps, kind });
      failures = 0;
      console.log(new Date().toISOString(), kind, result.fixtures, 'fixtures',
        result.errors.length ? result.errors.join('; ') : 'ok');
      await new Promise(r => setTimeout(r, intervalMs));
    } catch (error) {
      failures++;
      const wait = backoffMs(failures);
      console.warn(new Date().toISOString(), kind, 'failed:', error.message,
        `retrying in ${Math.round(wait / 60000)}m`);
      await new Promise(r => setTimeout(r, wait));
    }
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const pool = dryRun ? null : createDatabasePool();
  const deps = {
    sportyBet: createSportyBetBooking(),
    snapshots: pool ? createBoardSnapshots(pool) : { save: async () => {} },
  };
  console.log('Voltron feed worker starting', dryRun ? '(dry run)' : '',
    `live every ${liveMs / 60000}m, pre-match every ${dailyMs / 60000}m`);
  if (dryRun) {
    for (const kind of ['live', 'daily']) {
      const result = await runCycle({ ...deps, kind, dry: true });
      console.log(kind, result.fixtures, 'fixtures', result.errors);
    }
    process.exit(0);
  }
  process.on('SIGTERM', () => process.exit(0));
  // Ticket status syncs on the same 10-minute cadence: settle pending
  // bookings from SportyBet and write results to the database.
  const { settlePendingBookings, createBot } = await import('./automation.js');
  const { gatedSportyBet } = await import('./sportybet-sync.js');
  const gated = gatedSportyBet(deps.sportyBet, { snapshots: deps.snapshots });
  const settleLoop = async () => {
    for (;;) {
      try {
        const settled = await settlePendingBookings(pool, gated,
          { limit: 50, telegram: createBot(pool) });
        console.log(new Date().toISOString(), 'ticket status sync ok', settled ?? '');
      } catch (error) {
        console.warn(new Date().toISOString(), 'ticket status sync failed:', error.message);
      }
      await new Promise(r => setTimeout(r, 10 * 60000));
    }
  };
  await Promise.all([loop('live', liveMs, deps), loop('daily', dailyMs, deps), settleLoop()]);
}
