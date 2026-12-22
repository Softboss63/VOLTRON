// Real SportyBet booking codes for the daily slips and odds ladder
// (Franklin, 2026-12-20: "The booking system should be able to book the
// selections and provide a code I can paste into sportybet to view my
// selections.") The access probe that morning got a clean 200 with 419
// fixtures, so this runs — carefully.
//
// Pool first, codes second. Booking finished tickets leg by leg would kill
// a whole ticket on one team-name mismatch, so the sync fetches the
// SportyBet soccer catalogue once, matches the stored OddsPapi fixtures
// against it, reads event details only for the fixtures that matched, and
// keeps only the legs SportyBet actually offers right now, at SportyBet's
// own odds. The slips and ladder are then built from that bookable pool
// under the usual rules, and each ticket gets one share code that must
// reload with every exact selection before it's stored.
//
// The hard lines don't move: no login, session, OTP or captcha, no proxy or
// IP rotation, no bet placement or staking, and never an invented code. A
// ticket whose code fails shows its selections and the reason. This sync
// has its own switch and its own shared claim — SPORTYBET_AUTOMATION
// still governs the old boards, scans and staking, and stays off. A 19411
// or a success ends SportyBet calls for the Lagos day; only a failure that
// was not a rate limit may be tried again, at least two hours later and
// never more than four attempts in the day.
import { buildDailySlips, buildOddsLadder } from './bridge.js';
import { oddspapiLegs } from './oddspapi.js';
import { createSportyBetBooking, marketFor, matchFixture, matchOutcome, teamName } from './sportybet.js';

// Bump when a fix genuinely needs today's claim retaken. The claim key
// carries the version, so a deliberate redeploy can re-run today while a
// scheduler poking the route all afternoon still can't.
export const CODE_SYNC_VERSION = 1;
export const CODE_SYNC_MAX_ATTEMPTS = 4;
export const CODE_SYNC_RETRY_GAP_MS = 2 * 3600000;
export const bookingCodesEnabled = (env = process.env) =>
  String(env.SPORTYBET_BOOKING_CODES || '').toLowerCase() !== 'off';
const CALL_GAP_MS = 300; // polite pacing between upstream calls
const KICKOFF_BUFFER_MS = 10 * 60000; // a code for a game starting in 3 minutes helps nobody
const TIME_TOLERANCE = 15 * 60000;

export const lagosDate = at => new Intl.DateTimeFormat('en-CA',
  { timeZone: 'Africa/Lagos', year: 'numeric', month: '2-digit', day: '2-digit' })
  .format(new Date(at));
// Lagos is UTC+1 all year, so midnight arithmetic is safe here.
const nextLagosMidnight = date => Date.parse(`${date}T00:00:00+01:00`) + 86400000;
const decode = v => (typeof v === 'string' ? JSON.parse(v) : v);
const watTime = iso => new Intl.DateTimeFormat('en-GB', { timeZone: 'Africa/Lagos',
  day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', hour12: false })
  .format(new Date(iso)) + ' WAT';

// --- Leg mapping --------------------------------------------------------
// Stored labels are the only description oddspapiLegs returns ("Over 2.5
// goals", "Both teams to score: Yes", "1X double chance (home or draw)"),
// so the mapping is strict about them. Anything else — a straight win
// hiding in a double-chance pair, a quarter line, a label we don't
// recognise — maps to null and never reaches SportyBet.
export function legPick(leg) {
  if (!leg || leg.sport !== 'soccer' || leg.kind !== 'prematch') return null;
  const label = String(leg.label || '').trim();
  let suffix = null, line;
  if (leg.market === 'btts') {
    const m = /^Both teams to score: (Yes|No)$/.exec(label);
    if (m) suffix = m[1] === 'Yes' ? 'btts_yes' : 'btts_no';
  } else if (leg.market === 'doublechance') {
    const m = /^(1X|X2|12) double chance\b/i.exec(label);
    if (m) suffix = 'double_chance_' + m[1].toLowerCase();
  } else if (leg.market === 'totals') {
    const m = /^(Over|Under) (\d+(?:\.\d+)?) goals$/.exec(label);
    // Whole and half lines only, same as the stored pool's own rule.
    if (m && Number.isInteger(Number(m[2]) * 2)) { suffix = m[1].toLowerCase(); line = Number(m[2]); }
  }
  if (!suffix) return null;
  const pick = { ...leg, id: `${leg.fixtureId}:${suffix}` };
  if (line != null) pick.line = line;
  return marketFor(pick) ? pick : null;
}

// --- Fixture matching ---------------------------------------------------
// Sources disagree about club furniture, not about clubs: "TSG Hoffenheim"
// vs "Hoffenheim", "Atalanta BC" vs "Atalanta", "RC Deportivo de A Coruna"
// vs "Deportivo La Coruna", "Schalke 04" vs "Schalke". Exact matching runs
// first; the fallback compares distinctive tokens for BOTH teams at the
// same kickoff, and only accepts a strictly best candidate. No hand-guessed
// alias table — unmatched fixtures are logged with whatever SportyBet listed
// at that kickoff, so any future alias comes from evidence.
const GENERIC_TOKENS = new Set(['fc', 'cf', 'sc', 'afc', 'fk', 'ac', 'as', 'ss', 'ssc', 'us',
  'rc', 'rcd', 'sd', 'ca', 'cd', 'ud', 'cfc', 'bc', 'sv', 'tsg', 'vfb', 'vfl', 'bsc', 'sg',
  'de', 'la', 'a', 'el', 'the', 'calcio', 'club', 'football']);
// 'city', 'united', 'real' stay distinctive: Manchester City and Manchester
// United must never collapse into the same token set.
export function teamTokens(name) {
  const tokens = teamName(name).split(' ')
    .filter(t => t && !GENERIC_TOKENS.has(t) && !/^\d+$/.test(t));
  return new Set(tokens.length ? tokens : teamName(name).split(' ').filter(Boolean));
}
function teamScore(a, b) {
  const [x, y] = [teamTokens(a), teamTokens(b)];
  if (!x.size || !y.size) return 0;
  const shared = [...x].filter(t => y.has(t)).length;
  if (!shared) return 0;
  const subset = shared === Math.min(x.size, y.size);
  const jaccard = shared / new Set([...x, ...y]).size;
  return subset || jaccard >= 0.5 ? 1 + jaccard : 0;
}
const openAtKickoff = (fixture, events, now) => events.filter(event =>
  /^sr:match:\d+$/.test(event.eventId) && event.sport?.id === 'sr:sport:1'
  && Number(event.status) === 0 && event.banned !== true
  && Math.abs(Number(event.estimateStartTime) - Date.parse(fixture.kickoff)) <= TIME_TOLERANCE
  && Number(event.estimateStartTime) > now);

export function matchPoolFixture(fixture, events, now = Date.now()) {
  if (Date.parse(fixture.kickoff) <= now) return null;
  const exact = matchFixture({ ...fixture, kind: 'prematch', sport: 'soccer' }, events, now);
  if (exact) return exact;
  const scored = [...new Map(openAtKickoff(fixture, events, now)
    .map(event => [event.eventId, event])).values()]
    .map(event => ({ event,
      score: Math.min(teamScore(fixture.home, event.homeTeamName),
        teamScore(fixture.away, event.awayTeamName)) }))
    .filter(c => c.score > 0)
    .sort((a, b) => b.score - a.score);
  if (!scored.length) return null;
  // Two equally good readings of the same fixture is not a match, it's a
  // coin flip with Franklin's money. Only a strictly best candidate wins.
  return scored.length === 1 || scored[0].score > scored[1].score ? scored[0].event : null;
}

// What SportyBet listed at that kickoff, kept with every mismatch so the
// next fix is based on its real names rather than a guess.
const mismatchEvidence = (fixture, events, now) => ({
  fixture: `${fixture.home} vs ${fixture.away}`, league: fixture.league, kickoff: fixture.kickoff,
  sportyBetAtThatKickoff: openAtKickoff(fixture, events, now).slice(0, 4)
    .map(e => `${e.homeTeamName} vs ${e.awayTeamName}`),
});

// --- Storage ------------------------------------------------------------
export async function ensureCodeTables(pool) {
  await pool.query(`CREATE TABLE IF NOT EXISTS sportybet_code_claims (
    claim_key VARCHAR(64) NOT NULL PRIMARY KEY,
    claimed_at DATETIME(3) NOT NULL
  ) ENGINE=InnoDB`);
  await pool.query(`CREATE TABLE IF NOT EXISTS sportybet_codes_state (
    id INT NOT NULL PRIMARY KEY,
    payload JSON NOT NULL,
    updated_at DATETIME(3) NOT NULL
  ) ENGINE=InnoDB`);
}
export async function loadCodeState(pool, { now = Date.now() } = {}) {
  await ensureCodeTables(pool);
  const [rows] = await pool.execute('SELECT payload FROM sportybet_codes_state WHERE id=1');
  const state = rows.length ? decode(rows[0].payload) : {};
  // Today's claim rows ride along for the status copy. Reads stay reads:
  // this is TiDB only, and page loads never call SportyBet.
  return { ...state, claimRows: await loadClaimRows(pool, lagosDate(now)).catch(() => []) };
}
async function saveCodeState(pool, { claimRows, ...state }) {
  await pool.execute(
    `INSERT INTO sportybet_codes_state (id, payload, updated_at) VALUES (?, ?, ?)
     ON DUPLICATE KEY UPDATE payload=VALUES(payload), updated_at=VALUES(updated_at)`,
    [1, JSON.stringify(state), new Date()]);
}

// --- The shared claim ---------------------------------------------------
// One claim row per attempt, in TiDB, so every instance sees the same
// count. Attempt 1 keeps the original key shape from PR #61
// ("2026-12-20:v1"), which means the row already in production from the
// 14:14 WAT run on 2026-12-20 reads as attempt 1 with its real claimed_at
// — no migration, no CODE_SYNC_VERSION bump by hand. Later attempts add
// ":a2", ":a3", ":a4", and INSERT IGNORE on that key is what makes two
// instances racing for the same attempt produce exactly one runner.
const claimKey = (date, attempt) =>
  `${date}:v${CODE_SYNC_VERSION}` + (attempt > 1 ? `:a${attempt}` : '');
const claimTime = v => v instanceof Date ? v.getTime()
  : typeof v === 'number' ? v : Date.parse(String(v).replace(' ', 'T'));

export function parseClaimRows(rows = [], date) {
  const pattern = new RegExp(`^${date}:v${CODE_SYNC_VERSION}(?::a(\\d+))?$`);
  return (rows || []).flatMap(row => {
    const m = pattern.exec(String(row?.claim_key || ''));
    const at = claimTime(row?.claimed_at);
    return m && Number.isFinite(at) ? [{ attempt: m[1] ? Number(m[1]) : 1, at }] : [];
  }).sort((a, b) => a.attempt - b.attempt || a.at - b.at);
}

async function loadClaimRows(pool, date) {
  const [rows] = await pool.execute(
    'SELECT claim_key, claimed_at FROM sportybet_code_claims WHERE claim_key LIKE ?',
    [`${date}:v${CODE_SYNC_VERSION}%`]);
  return rows;
}

// The one place that decides whether another attempt may run, and the
// wording the route and the Bookings page both show. Keeping them together
// means the page can't promise a retry the claim would refuse.
//
// A 19411 ends the day. That error is SportyBet saying the shared
// datacenter IPs are rate-limited, and Franklin's standing order keeps
// SportyBet automation off until official access is granted, so Voltron
// does not keep knocking later the same day to see if the limit lifted.
// The retry gap and daily cap cover failures that weren't a rate limit —
// a stored pool that wasn't ready, an upstream 5xx, a crash before the
// outcome was recorded.
export function codeSyncStatus(state = {}, claimRows = [], now = Date.now()) {
  const date = lagosDate(now);
  const claims = parseClaimRows(claimRows, date);
  const attemptsUsed = claims.length ? Math.max(...claims.map(c => c.attempt)) : 0;
  const lastAt = claims.length ? Math.max(...claims.map(c => c.at)) : null;
  const midnight = nextLagosMidnight(date);
  const failure = state?.lastFailure?.date === date ? state.lastFailure : null;
  const succeeded = state?.codes?.date === date;
  const base = { date, attemptsUsed, maxAttempts: CODE_SYNC_MAX_ATTEMPTS,
    retryGapHours: CODE_SYNC_RETRY_GAP_MS / 3600000,
    lastAttemptAt: lastAt ? new Date(lastAt).toISOString() : null,
    rateLimited: Boolean(failure?.rateLimited), succeeded };
  const used = attemptsUsed
    ? `Attempt ${attemptsUsed} of ${CODE_SYNC_MAX_ATTEMPTS} ran at ${watTime(new Date(lastAt).toISOString())}.`
    : 'No code sync attempt has run today.';
  const done = (status, reason, next = midnight) => ({ ...base, status, eligible: false,
    nextAttemptAt: new Date(next).toISOString(), reason,
    message: `${used} ${reason} Next attempt: ${watTime(new Date(next).toISOString())}.` });
  if (succeeded) return done('succeeded',
    'It produced verified codes, so Voltron makes no more SportyBet calls today.');
  if (failure?.rateLimited) return done('rate-limited',
    'SportyBet rate-limited it (19411) on an upstream call, so Voltron stopped there and won\'t call SportyBet again today — retrying a rate limit later the same day is exactly the hammering the claim exists to prevent, and official SportyBet access hasn\'t been granted yet.');
  if (attemptsUsed >= CODE_SYNC_MAX_ATTEMPTS) return done('cap-reached',
    `That reaches the hard cap of ${CODE_SYNC_MAX_ATTEMPTS} attempts for the Lagos day, so no more attempts run today.`);
  if (lastAt && now < lastAt + CODE_SYNC_RETRY_GAP_MS) {
    const next = Math.min(lastAt + CODE_SYNC_RETRY_GAP_MS, midnight);
    return done('waiting',
      `It failed without a rate limit${failure?.message ? ` (${failure.message})` : ''}, and attempts stay at least two hours apart.`,
      next);
  }
  return { ...base, status: attemptsUsed ? 'eligible' : 'not-run', eligible: true,
    nextAttemptAt: new Date(now).toISOString(),
    reason: attemptsUsed ? 'The two-hour gap has passed and the daily cap hasn\'t been reached.'
      : 'The daily code sync hasn\'t run yet.',
    message: attemptsUsed
      ? `${used} It failed without a rate limit, the two-hour gap has passed, and attempt ${attemptsUsed + 1} of ${CODE_SYNC_MAX_ATTEMPTS} may run the next time the sync route is called.`
      : `${used} It may run the next time the sync route is called, ideally once around 07:35 WAT after the OddsPapi sync.` };
}

// --- The sync -----------------------------------------------------------
function copyText(title, ticket) {
  const head = ticket.bookingCode
    ? `Voltron ${title} — SportyBet code ${ticket.bookingCode} · combined ${ticket.combinedOdds.toFixed(2)} (SportyBet odds; paste the code into SportyBet, review it, and place any bet yourself)`
    : `Voltron ${title} — combined ${ticket.combinedOdds.toFixed(2)} (no verified SportyBet code for this one: ${ticket.codeError || 'not generated'}; enter the selections yourself)`;
  return [head, ...ticket.legs.map((l, i) =>
    `${i + 1}. ${watTime(l.kickoff)} · ${l.home} vs ${l.away} (${l.league}) — ${l.label} @ ${l.odds.toFixed(2)}`)].join('\n');
}

export async function syncSportyBetCodes(pool, {
  client = createSportyBetBooking(), now = Date.now(),
  sleep = ms => new Promise(r => setTimeout(r, ms)),
  legsLoader = oddspapiLegs, enabled = bookingCodesEnabled(),
} = {}) {
  const date = lagosDate(now);
  // Timing-abuse guard (security audit 2026-12-22): this route is public,
  // and attempts are capped per Lagos day. Without a start time, pokes in
  // the small hours burn all four attempts before the 07:20 fixtures sync
  // and 07:35 scheduled run. Attempts open at 07:00 WAT (06:00 UTC).
  if (new Date(now).getUTCHours() < 6) return { enabled: true, ran: false, date,
    upstreamCalls: 0, attemptsUsed: 0,
    reason: 'Booking-code attempts open at 07:00 WAT, after the daily fixtures sync. No attempt was spent.' };
  if (!enabled) return { enabled: false, ran: false, date,
    reason: 'SPORTYBET_BOOKING_CODES=off, so no SportyBet calls were made.' };
  await ensureCodeTables(pool);
  const before = await loadCodeState(pool, { now });
  let claimRows = before.claimRows || [];
  const refuse = status => ({ enabled: true, ran: false, upstreamCalls: 0,
    alreadyRanToday: status.attemptsUsed > 0, date,
    attemptsUsed: status.attemptsUsed, maxAttempts: status.maxAttempts,
    nextAttemptAt: status.nextAttemptAt, syncStatus: status,
    reason: status.message,
    generatedAt: before.codes?.generatedAt || null,
    lastFailure: before.lastFailure || null,
    sync: before.codes?.sync || before.lastAttempt || null });
  const status = codeSyncStatus(before, claimRows, now);
  if (!status.eligible) return refuse(status);
  const attempt = status.attemptsUsed + 1;
  const [claim] = await pool.execute(
    'INSERT IGNORE INTO sportybet_code_claims (claim_key, claimed_at) VALUES (?, ?)',
    [claimKey(date, attempt), new Date(now)]);
  if (!claim.affectedRows) {
    // Another instance won this attempt between our read and our insert.
    claimRows = await loadClaimRows(pool, date).catch(() => claimRows);
    return refuse(codeSyncStatus(before, claimRows, now));
  }
  claimRows = [...claimRows, { claim_key: claimKey(date, attempt), claimed_at: new Date(now) }];

  const callsBefore = client.upstreamCalls();
  const upstreamCalls = () => client.upstreamCalls() - callsBefore;
  const fail = async (error, extra = {}) => {
    const rateLimited = error?.code === 'SPORTYBET_RATE_LIMITED';
    const backoffUntil = rateLimited || attempt >= CODE_SYNC_MAX_ATTEMPTS
      ? nextLagosMidnight(date)
      : Math.min(now + CODE_SYNC_RETRY_GAP_MS, nextLagosMidnight(date));
    const lastFailure = { at: new Date(now).toISOString(), date, attempt,
      attemptsUsed: attempt, maxAttempts: CODE_SYNC_MAX_ATTEMPTS,
      // The client's circuit breaker says 10 minutes; this sync's real
      // backoff is what the claim enforces, and the page should say that.
      message: rateLimited
        ? 'SportyBet rate-limited the code sync (19411), so Voltron stopped and won\'t call it again today.'
        : String(error?.message || error), rateLimited,
      upstreamCalls: upstreamCalls(),
      backoffUntil: new Date(backoffUntil).toISOString(),
      nextAttemptAt: new Date(backoffUntil).toISOString() };
    // The failure and the attempt count live in TiDB, so polls on any
    // instance can't turn a 19411 into hammering. Last good codes stay.
    await saveCodeState(pool, { ...before, lastFailure, lastAttempt: { ...extra, ...lastFailure } })
      .catch(() => {});
    return { enabled: true, ran: true, ok: false, date, ...extra, ...lastFailure,
      syncStatus: codeSyncStatus({ ...before, lastFailure }, claimRows, now),
      keptLastGoodCodes: Boolean(before.codes),
      generatedAt: before.codes?.generatedAt || null };
  };

  let stored;
  try {
    stored = (await legsLoader(pool, { now }))
      .filter(l => Date.parse(l.kickoff) > now + KICKOFF_BUFFER_MS);
  } catch (error) { return fail(error); }
  if (!stored.length) {
    return fail(new Error('No stored pre-match fixtures are far enough from kickoff to book.'));
  }
  const fixtures = [...new Map(stored.map(l => [l.fixtureId, l])).values()];
  const horizon = Math.min(168, Math.max(48,
    Math.ceil((Math.max(...stored.map(l => Date.parse(l.kickoff))) - now) / 3600000) + 1));

  let events;
  try { events = await client.catalogue('soccer', false, horizon); }
  catch (error) { return fail(error, { storedFixtures: fixtures.length }); }

  const mismatches = [], droppedLegs = [];
  const bookable = [];
  const seenSelections = new Set();
  let matched = 0, offered = 0;
  for (const fixture of fixtures) {
    const event = matchPoolFixture(fixture, events, now);
    if (!event) { mismatches.push(mismatchEvidence(fixture, events, now)); continue; }
    matched++;
    await sleep(CALL_GAP_MS);
    let detail;
    try { detail = await client.event(event.eventId); }
    catch (error) {
      if (error?.code === 'SPORTYBET_RATE_LIMITED') {
        return fail(error, { storedFixtures: fixtures.length, matchedFixtures: matched, mismatches });
      }
      droppedLegs.push({ fixture: `${fixture.home} vs ${fixture.away}`, reason: `event details unavailable: ${error.message}` });
      continue;
    }
    if (detail.eventId !== event.eventId || Number(detail.status) !== 0 || detail.banned === true
        || Number(detail.estimateStartTime) <= now) {
      droppedLegs.push({ fixture: `${fixture.home} vs ${fixture.away}`, reason: 'SportyBet no longer lists it as open pre-match' });
      continue;
    }
    for (const leg of stored.filter(l => l.fixtureId === fixture.fixtureId)) {
      const pick = legPick(leg);
      if (!pick) { droppedLegs.push({ fixture: `${leg.home} vs ${leg.away}`, leg: leg.label, reason: 'label has no allowed SportyBet market' }); continue; }
      const selection = matchOutcome(detail, pick, marketFor(pick));
      if (!selection) { droppedLegs.push({ fixture: `${leg.home} vs ${leg.away}`, leg: leg.label, reason: 'SportyBet does not offer this market/line right now' }); continue; }
      const key = JSON.stringify([selection.eventId, selection.marketId, selection.specifier, selection.outcomeId]);
      if (seenSelections.has(key)) continue;
      seenSelections.add(key);
      offered++;
      // SportyBet's names, kickoff and odds from here on — that's the ticket
      // Franklin will see when he pastes the code. The probability stays the
      // de-vigged market estimate the stored pool carried, labelled as such
      // in the UI rather than silently mixed.
      bookable.push({ ...leg,
        home: detail.homeTeamName, away: detail.awayTeamName,
        kickoff: new Date(Number(detail.estimateStartTime)).toISOString(),
        odds: selection.odds, storedOdds: leg.odds, bookmaker: 'SportyBet',
        oddsSource: 'SportyBet', sporty: selection });
    }
  }
  const bookableFixtures = new Set(bookable.map(l => l.fixtureId)).size;
  const sync = { date, version: CODE_SYNC_VERSION, attempt, attemptsUsed: attempt,
    maxAttempts: CODE_SYNC_MAX_ATTEMPTS, horizonHours: horizon,
    storedFixtures: fixtures.length, matchedFixtures: matched, bookableFixtures,
    storedLegs: stored.length, bookableLegs: offered,
    catalogueEvents: events.length, mismatches,
    droppedLegs: droppedLegs.slice(0, 40), droppedLegCount: droppedLegs.length };
  if (bookableFixtures < 3) {
    return fail(new Error(`Only ${bookableFixtures} stored fixtures are bookable on SportyBet right now, too few for a ticket under the rules.`), sync);
  }

  const { slips } = buildDailySlips(bookable, { now });
  const ladder = buildOddsLadder(bookable, { now });
  const codeCache = new Map();
  let rateLimitedDuringCodes = null;
  async function withCode(ticket, title) {
    if (ticket.unavailable) return ticket;
    const base = { ...ticket, bookingCode: null, codeUrl: null, codeExpiresAt: null };
    if (rateLimitedDuringCodes) {
      return { ...base, codeError: 'SportyBet rate-limited the sync partway through, so this ticket was not booked.',
        copyText: copyText(title, { ...base, codeError: 'SportyBet rate-limited the sync partway through' }) };
    }
    const selections = ticket.legs.map(l => l.sporty);
    const key = JSON.stringify(selections.map(s => [s.eventId, s.marketId, s.specifier, s.outcomeId]).sort());
    try {
      if (!codeCache.has(key)) {
        await sleep(CALL_GAP_MS);
        codeCache.set(key, await client.shareSelections(selections));
      }
      const shared = codeCache.get(key);
      // Odds as reloaded from SportyBet, so the combined price on the page
      // is the one behind the code.
      const legs = ticket.legs.map((leg, i) => ({ ...leg, odds: shared.odds[i] }));
      const combinedOdds = Number(legs.reduce((a, l) => a * l.odds, 1).toFixed(2));
      const coded = { ...base, legs, combinedOdds, bookingCode: shared.code,
        codeUrl: shared.url, codeExpiresAt: new Date(shared.expiresAt).toISOString(),
        codeError: null,
        ...(ticket.target ? { targetMet: combinedOdds >= ticket.target } : {}) };
      return { ...coded, copyText: copyText(title, coded) };
    } catch (error) {
      if (error?.code === 'SPORTYBET_RATE_LIMITED') rateLimitedDuringCodes = error;
      const uncoded = { ...base, codeError: String(error.message || error) };
      return { ...uncoded, copyText: copyText(title, uncoded) };
    }
  }
  const codedSlips = [];
  for (const slip of slips) codedSlips.push(await withCode(slip, `${slip.label} slip`));
  const codedLadder = [];
  for (const tier of ladder) codedLadder.push(await withCode(tier, `${tier.target}-odds ticket`));

  const withCodes = [...codedSlips, ...codedLadder].filter(t => t.bookingCode).length;
  sync.tickets = codedSlips.length + codedLadder.filter(t => !t.unavailable).length;
  sync.codes = withCodes;
  sync.upstreamCalls = upstreamCalls();
  sync.rateLimitedDuringCodes = Boolean(rateLimitedDuringCodes);
  if (!withCodes) {
    // A run that produced no verified code must not overwrite real codes.
    return fail(rateLimitedDuringCodes
      || new Error('SportyBet did not verify a single booking code this run.'), sync);
  }
  const generatedAt = new Date(now).toISOString();
  const codes = { generatedAt, date, slips: codedSlips, ladder: codedLadder, ticket: null,
    legsConsidered: bookable.length, leagues: [...new Set(bookable.map(l => l.league))],
    fetchedAt: generatedAt, sync,
    source: 'SportyBet booking codes, generated once a day from the stored fixture pool (SportyBet odds; probabilities are de-vigged market estimates)',
    note: 'Every code below came from SportyBet itself and was reloaded to check each selection is really on it. Paste a code into SportyBet, review the ticket, and place any bet yourself — no bet is placed for you, and odds can still move before you book. '
      + 'No straight home/away, combined 3.00+, one leg per game, pre-match only, today-first (Africa/Lagos).'
      + (rateLimitedDuringCodes ? ' SportyBet rate-limited the sync partway through, so tickets after that point carry selections and the reason instead of a code.' : '') };
  await saveCodeState(pool, { codes, lastFailure: rateLimitedDuringCodes
    ? { at: generatedAt, date, message: rateLimitedDuringCodes.message, rateLimited: true,
        upstreamCalls: sync.upstreamCalls, backoffUntil: new Date(nextLagosMidnight(date)).toISOString() }
    : null, lastAttempt: sync });
  return { enabled: true, ran: true, ok: true, date, generatedAt, ...sync,
    nextAttemptAt: new Date(nextLagosMidnight(date)).toISOString(),
    syncStatus: codeSyncStatus({ codes, lastFailure: rateLimitedDuringCodes
      ? { date, rateLimited: true } : null }, claimRows, now),
    slipCodes: codedSlips.map(s => ({ id: s.id, code: s.bookingCode, combinedOdds: s.combinedOdds,
      legs: s.legs.length, window: s.window, codeExpiresAt: s.codeExpiresAt, codeError: s.codeError })),
    ladderCodes: codedLadder.map(t => t.unavailable
      ? { target: t.target, unavailable: true, reason: t.reason }
      : { target: t.target, code: t.bookingCode, combinedOdds: t.combinedOdds, legs: t.legs.length,
          window: t.window, ticketProbability: t.ticketProbability, codeExpiresAt: t.codeExpiresAt, codeError: t.codeError }) };
}

// --- Reads (never call SportyBet) ---------------------------------------
// A stored code is only usable while SportyBet's deadline is ahead of us
// and every game is still to kick off. Expired code + future games keeps
// the selections and says why; a kicked-off game withdraws the ticket.
export function sanitizeCodes(codes, now = Date.now()) {
  if (!codes) return null;
  const strip = ticket => {
    const { legs, ...rest } = ticket;
    return { ...rest, legs: legs.map(({ sporty, ...leg }) => leg) };
  };
  const check = ticket => {
    if (ticket.legs.some(l => Date.parse(l.kickoff) <= now)) return 'kicked-off';
    if (ticket.bookingCode && Date.parse(ticket.codeExpiresAt) <= now) {
      const uncoded = { ...ticket, bookingCode: null, codeUrl: null,
        codeError: `The SportyBet code expired at ${watTime(ticket.codeExpiresAt)}, so it isn't shown as usable.` };
      return { ...uncoded, copyText: copyText(ticket.target ? `${ticket.target}-odds ticket` : `${ticket.label} slip`, uncoded) };
    }
    return ticket;
  };
  const slips = (codes.slips || []).map(check).filter(t => t !== 'kicked-off').map(strip);
  const ladder = (codes.ladder || []).map(tier => {
    if (tier.unavailable) return tier;
    const checked = check(tier);
    return checked === 'kicked-off'
      ? { target: tier.target, label: tier.label, unavailable: true, bookingCode: null,
          reason: 'A game on today\'s ticket for this tier has kicked off, so its code was withdrawn rather than shown as usable. The next daily sync rebuilds it.' }
      : strip(checked);
  });
  if (!slips.length && !ladder.some(t => !t.unavailable)) return null;
  return { ...codes, slips, ladder };
}

export function applySportyBetCodes(state, selections, { now = Date.now() } = {}) {
  const usable = sanitizeCodes(state?.codes, now);
  const syncStatus = codeSyncStatus(state || {}, state?.claimRows || [], now);
  if (usable) {
    const { sync, date, ...rest } = usable;
    return { ...rest, codes: { status: 'live', generatedAt: usable.generatedAt, date,
      ageHours: Number(((now - Date.parse(usable.generatedAt)) / 3600000).toFixed(1)),
      sync, syncStatus, lastFailure: state.lastFailure || null } };
  }
  if (!selections) return selections;
  const failureMessage = state?.lastFailure?.rateLimited
    ? 'SportyBet rate-limited the code sync (19411), so Voltron stopped and won\'t call it again today'
    : state?.lastFailure?.message;
  const reason = state?.lastFailure
    ? `The last code sync didn't produce usable codes (${failureMessage})`
    : state?.codes ? 'The stored codes have expired or their games have kicked off'
    : 'No code sync has run yet';
  return { ...selections,
    note: `${reason}, so these are copyable selections from the stored pool without a SportyBet code. ${selections.note || ''}`,
    codes: { status: 'fallback', reason, syncStatus, lastFailure: state?.lastFailure || null,
      generatedAt: state?.codes?.generatedAt || null } };
}
