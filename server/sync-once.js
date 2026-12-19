// One sync, then exit. Run by GitHub Actions every 10 minutes on GitHub's
// machines (their IP, not Vercel's shared rate-limited ones):
// 1. Binary Expert Trader cycle — settle expired predictions, generate fade-extremes
//    signals if a boundary is near, drop them in Telegram —
//    so predictions keep coming without anyone keeping the page open.
//    This runs first and independently: a SportyBet pause or rate limit
//    must never stop the trader.
// 2. SportyBet live + pre-match boards to TiDB snapshots and Redis, pending
//    ticket status settled, then a ticket scan. Same public feed, no
//    SportyBet login.
// Env: TIDB_* (or DB_*) required; KV_REST_API_* / UPSTASH_* for Redis;
// TELEGRAM_BOT_TOKEN optional for ticket and binary notifications.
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
import { gatedSportyBet, sportyBetPaused, sportyBetAutomationEnabled } from './sportybet-sync.js';
import { runBinaryCycle } from './binary-trader.js';

const pool = createDatabasePool();
const telegram = createBot(pool);
let failed = false;

// Binary predictions first, whatever SportyBet is doing.
try {
  const binary = await runBinaryCycle(pool, { telegram, source: 'sync' });
  const { stored, settledCount, waiting, boundaryAt } = binary.automation;
  console.log('binary trader ok, boundary:', boundaryAt, 'settled:', settledCount,
    'new predictions:', stored.length, 'waiting:', waiting.length);
  for (const signal of stored)
    console.log('binary prediction:', signal.pair, signal.direction,
      Math.round(signal.probability * 100) + '% calibrated', signal.setupName || '',
      signal.shadow ? '(shadow)' : '', 'telegram chats:', signal.telegramSent);
  for (const item of waiting)
    console.log('binary waiting:', item.pair, '-', item.reason);
} catch (error) {
  failed = true;
  console.warn('binary trader cycle failed:', error.message);
}

if (!sportyBetAutomationEnabled()) {
  // Off until SportyBet grants official access (SPORTYBET_AUTOMATION=on
  // brings it back). Exit 0 unconditionally — even a binary backup hiccup
  // must not fail this job and restart GitHub's routine failure mail; the
  // trader's primary minute cycle runs independently anyway.
  console.log('SportyBet automation off (awaiting official access); no SportyBet calls this run. Binary backup cycle above is best-effort only.');
  await pool.end().catch(() => {});
  process.exit(0);
}
if (sportyBetPaused()) {
  console.log('SportyBet calls paused; skipping SportyBet sync this run (binary trader already ran).');
  await pool.end().catch(() => {});
  process.exit(failed ? 1 : 0);
}
const sportyBet = createSportyBetBooking();
const snapshots = createBoardSnapshots(pool);
let sportyFailed = false;
for (const kind of ['live', 'daily']) {
  try {
    const result = await runCycle({ sportyBet, snapshots, kind, dry: false });
    console.log(kind, result.fixtures, 'fixtures',
      result.errors.length ? result.errors.join('; ') : 'ok');
  } catch (error) {
    sportyFailed = true;
    console.warn(kind, 'sync failed:', error.message);
  }
}
try {
  const gated = gatedSportyBet(sportyBet, { snapshots });
  await settlePendingBookings(pool, gated, { limit: 50, telegram });
  console.log('ticket status sync ok');
} catch (error) {
  sportyFailed = true;
  console.warn('ticket status sync failed:', error.message);
}
// Fresh fixtures just landed: scan for tickets right now and send any new
// booking codes to Telegram in the same run. If the boards failed (rate
// limit), skip the scan entirely — verifying slips would only hammer a
// SportyBet that just told us to back off.
if (sportyFailed) {
  console.log('ticket scan skipped: board sync failed, backing off until next run');
} else try {
  const gated = gatedSportyBet(sportyBet, { snapshots });
  const { overview } = createAccountingOverview(pool);
  const result = await runAutomationTick(pool,
    { booking: gated, overview, telegram });
  console.log('ticket scan ok, accounts scanned:', result.scanned);
} catch (error) {
  sportyFailed = true;
  console.warn('ticket scan failed:', error.message);
}
await pool.end().catch(() => {});
process.exit(failed || sportyFailed ? 1 : 0);
