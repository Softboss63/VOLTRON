// One SportyBet sync, then exit. Run by GitHub Actions every 10 minutes on
// GitHub's machines (their IP, not Vercel's shared rate-limited ones):
// live + pre-match boards to TiDB snapshots and Redis, pending ticket
// status settled into the database. Same public feed, no SportyBet login.
// Env: TIDB_* (or DB_*) required; KV_REST_API_* / UPSTASH_* for Redis;
// TELEGRAM_BOT_TOKEN optional for settlement notifications.
import 'dotenv/config';
// Without APP_URL the Telegram bot treats this as local dev and starts
// long-polling, fighting the production webhook. Default it here so the
// workflow file doesn't need to carry it.
process.env.APP_URL ||= 'https://voltron-seven.vercel.app';
import { createDatabasePool } from './database.js';
import { createSportyBetBooking } from './sportybet.js';
import { createBoardSnapshots } from './board-snapshots.js';
import { runCycle } from './worker.js';
import { settlePendingBookings, createBot, runAutomationTick } from './automation.js';
import { createAccountingOverview } from './accounting.js';
import { gatedSportyBet, sportyBetPaused } from './sportybet-sync.js';

if (sportyBetPaused()) {
  console.log('SportyBet calls paused until 05:24 WAT; skipping this run entirely.');
  process.exit(0);
}
const pool = createDatabasePool();
const sportyBet = createSportyBetBooking();
const snapshots = createBoardSnapshots(pool);
let failed = false;
for (const kind of ['live', 'daily']) {
  try {
    const result = await runCycle({ sportyBet, snapshots, kind, dry: false });
    console.log(kind, result.fixtures, 'fixtures',
      result.errors.length ? result.errors.join('; ') : 'ok');
  } catch (error) {
    failed = true;
    console.warn(kind, 'sync failed:', error.message);
  }
}
try {
  const gated = gatedSportyBet(sportyBet, { snapshots });
  await settlePendingBookings(pool, gated, { limit: 50, telegram: createBot(pool) });
  console.log('ticket status sync ok');
} catch (error) {
  failed = true;
  console.warn('ticket status sync failed:', error.message);
}
// Fresh fixtures just landed: scan for tickets right now and send any new
// booking codes to Telegram in the same run. If the boards failed (rate
// limit), skip the scan entirely — verifying slips would only hammer a
// SportyBet that just told us to back off.
if (failed) {
  console.log('ticket scan skipped: board sync failed, backing off until next run');
} else try {
  const gated = gatedSportyBet(sportyBet, { snapshots });
  const { overview } = createAccountingOverview(pool);
  const result = await runAutomationTick(pool,
    { booking: gated, overview, telegram: createBot(pool) });
  console.log('ticket scan ok, accounts scanned:', result.scanned);
} catch (error) {
  failed = true;
  console.warn('ticket scan failed:', error.message);
}
await pool.end().catch(() => {});
process.exit(failed ? 1 : 0);
