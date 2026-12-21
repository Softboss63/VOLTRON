import { mergeBridgeBoard } from './bridge.js';

// Fixture and live boards, with every dependency injected so the fallback
// paths can be tested without a database or an upstream call. Extracted
// from index.js on 2026-12-21, after Franklin found crypto predictions and
// no soccer: a bridge board returned early and never started the daily job,
// so soccer predictions were missing every day SportyBet rate-limited us.
// The rule now is structural — every board, whatever served it, leaves
// through one finish function that registers its fixtures and (for the
// daily board) starts predictions. A new fallback can't skip either again
// without visibly bypassing that exit.

// No soccer or basketball game is still in play six hours after kickoff,
// extra time and overtime included. src/match-stage.js applies the same
// limit in the page, so a stale board can't present as live either way.
const LIVE_MAX_AGE_MS = 6 * 3600000;

export function createBoards({ snapshots, sportyBet, bridgeFixtures, fixtures, daily, startDaily, today }) {
  function finishDailyBoard(date, board) {
    for (const f of board.fixtures) {
      if (fixtures.get(f.id)?.state !== 'in') fixtures.set(f.id, f);
    }
    const job = daily.status(date);
    if (job.state === 'idle' || job.total !== board.fixtures.length
        || (job.finishedAt && Date.now() - Date.parse(job.finishedAt) > 300000)) startDaily(date, board.fixtures);
    return board;
  }

  // Saved data stays visible with its age, but a game that kicked off days
  // ago isn't live data any more — it's a finished game wearing an "in"
  // label. Retire those, say how many and why, and let the caller fall
  // through to today's matches when nothing current remains.
  function retireStaleLive(board) {
    if (!board) return board;
    const kept = board.fixtures.filter(f =>
      !(f.state === 'in' && Date.now() - Date.parse(f.kickoff) > LIVE_MAX_AGE_MS));
    const retired = board.fixtures.length - kept.length;
    if (!retired) return board;
    return { ...board, fixtures: kept,
      errors: [...(board.errors || []),
        `${retired} saved game${retired === 1 ? '' : 's'} kicked off more than six hours ago, so ${retired === 1 ? "it can't still be in play and isn't" : "they can't still be in play and aren't"} shown as live.`] };
  }
  function finishLiveBoard(board) {
    const current = retireStaleLive(board);
    for (const f of current.fixtures) { f.observedAt = current.fetchedAt; fixtures.set(f.id, f); }
    return current;
  }

  // Boards go through the shared cache (Redis when provisioned): one upstream
  // SportyBet call per TTL across all instances, stale board on upstream
  // failure instead of a 502. This is also what keeps us under SportyBet's
  // rate limit.
  async function loadSportyBoard(date) {
    const savedFresh = await snapshots.load('board:' + date).catch(() => null);
    if (savedFresh && savedFresh.snapshotAgeMinutes < 10) {
      const { snapshotAgeMinutes, ...board } = savedFresh;
      board.errors = (board.errors || []).filter(e => !/rate-limiting us/.test(e));
      return finishDailyBoard(date, board);
    }
    let board;
    try {
      board = await sportyBet.daily(date);
    } catch (error) {
      board = await snapshots.load('board:' + date).catch(() => null);
      if (!board || board.snapshotAgeMinutes > 30) {
        // Bridge soccer replaces the stale board, but it is still the day's
        // board: it continues to finishDailyBoard below like any other.
        board = mergeBridgeBoard(board, await bridgeFixtures(date)) || board;
      }
      if (!board) {
        const stored = await snapshots.storedFixtures(date);
        // Never surface the upstream 429 as a page error: an honest empty
        // board with the reason beats a broken fixtures page.
        board = { date, fixtures: stored, snapshot: true,
          errors: [stored.length
            ? 'SportyBet is rate-limiting us right now — showing matches saved in the database.'
            : 'SportyBet is rate-limiting us and the free bridge has no fixtures for this date in its 12 competitions. Fixtures return automatically when either source responds.'],
          source: stored.length ? 'Saved SportyBet fixtures' : 'No fixtures available right now',
          fetchedAt: new Date().toISOString(), timezone: 'Africa/Lagos' };
      }
    }
    return finishDailyBoard(date, board);
  }

  async function loadSportyLive() {
    // The feed worker (outside Vercel) keeps this snapshot fresh; serving it
    // means Vercel never calls SportyBet while the worker is healthy, which
    // is the permanent fix for the shared-IP rate limit.
    const savedFresh = await snapshots.load('board:live').catch(() => null);
    if (savedFresh && savedFresh.snapshotAgeMinutes < 10) {
      const { snapshotAgeMinutes, ...board } = savedFresh;
      board.errors = (board.errors || []).filter(e => !/rate-limiting us/.test(e));
      return finishLiveBoard(board);
    }
    try {
      return finishLiveBoard(await sportyBet.live());
    } catch {
      // Bridge games in play first, then the last saved live board — either
      // one only while its games could still be in play. The old code also
      // returned a bridge board of pre-match games here when nothing was
      // saved; the page filtered them straight back out, so that path only
      // hid today's stored matches below.
      const saved = await snapshots.load('board:live').catch(() => null);
      let candidate = saved;
      if (!saved || saved.snapshotAgeMinutes > 30) {
        candidate = mergeBridgeBoard(saved, await bridgeFixtures(today()), { live: true }) || saved;
      }
      const current = candidate && finishLiveBoard(candidate);
      if (current?.fixtures.length) return current;
      const stored = (await snapshots.storedFixtures(today()))
        // Matches that have kicked off are the live section's content even
        // when the feed is down; scores may lag until SportyBet lets us back in.
        .filter(f => Date.parse(f.kickoff) <= Date.now() + 3600000 && Date.parse(f.kickoff) >= Date.now() - 4 * 3600000)
        .map(f => Date.parse(f.kickoff) <= Date.now() ? { ...f, state: 'in' } : f);
      return { date: today(), fixtures: stored, snapshot: true,
        // Keep the retired board's age and reason on screen: an empty live
        // section with an honest explanation beats December 19 as "live".
        errors: [...(current?.errors || []), stored.length
          ? 'SportyBet is rate-limiting the live feed — showing today\'s saved matches until it clears. It refreshes every few minutes.'
          : 'No games are in play right now. Today\'s fixtures and their predictions are under Upcoming fixtures.'],
        source: 'Saved SportyBet fixtures', fetchedAt: new Date().toISOString(), timezone: 'Africa/Lagos' };
    }
  }
  return { loadSportyBoard, loadSportyLive };
}
