// OddsPapi daily fixtures (Franklin, 2026-12-20): "you call for the
// information, store it in the database, and then make predictions... that
// way the system will be able to make judicious use of the allocated usage."
//
// So this module has exactly two halves. syncOddspapi() is the only code
// that ever talks to api.oddspapi.io, and it runs at most once a day under
// a hard quota guard. Everything else — slips, status, the page — reads
// TiDB only. A page load can never spend a request.
//
// Quota budget (docs checked 2026-12-20, oddspapi.io/docs): the free plan
// is 250 requests a month, one call = one request whatever it returns, and
// errors count too. /account is unmetered. A normal day here costs:
//   1  /account             (unmetered — plan, usage, bookmakers on the key)
//   5  /fixtures            (one per league, 14-day pre-match window; the
//                            endpoint takes a single tournamentId)
//   1  /odds-by-tournaments (ALL leagues that have fixtures in one call —
//                            it accepts up to 5 tournamentIds, one bookmaker,
//                            every market in one response)
// That is 6 billable requests a day, fewer when a league is quiet or
// missing from the catalogue. Discovery (/tournaments + /markets) runs
// only when the cached catalogue is missing or over 30 days old, so about
// 2 requests a month. Worst month: 31×6 + 2 = 188 of 250, which leaves
// real headroom for a failed call or a manual re-sync. The guard still
// checks both our own DB counter and OddsPapi's request_count before
// spending anything, refuses a sync it cannot afford whole, and stops for
// the month at ODDSPAPI_MONTHLY_CEILING — because errors count too, and
// the key might get used elsewhere.
//
// The key lives only in process.env.ODDSPAPI_KEY (Vercel Production, added
// by Franklin). It is never logged, stored, or put in an error message.
import { buildDailySlips, buildBridgeTicket, buildOddsLadder, SLIP_PROFILES } from './bridge.js';

export const ODDSPAPI_BASE = 'https://api.oddspapi.io/v4';
export const ODDSPAPI_SOCCER_ID = 10; // docs: sportId 10 = Soccer
export const ODDSPAPI_FREE_LIMIT = 250;
export const ODDSPAPI_MONTHLY_CEILING = 240; // stop ourselves before OddsPapi does
export const ODDSPAPI_CATALOGUE_MAX_AGE_DAYS = 30;
// Bump when the market rules change, so a cached catalogue built under the
// old rules refreshes on the next sync instead of living for a month.
export const ODDSPAPI_CATALOGUE_VERSION = 2;
// 14 days, not 7: the window costs the same one request per league
// whatever its width, and a 7-day window over the Christmas break
// (2026-12-22) held almost nothing while Boxing Day sat just outside it.
export const ODDSPAPI_WINDOW_DAYS = 14;
export const ODDSPAPI_FRESH_HOURS = 36; // DB data older than this yields to the bridge
const MIN_CALL_GAP_MS = 600; // docs: 0.5s between calls per endpoint; RATE_LIMITED still counts

// The leagues Voltron already covers on the bridge, matched against the
// discovered catalogue by slug (+ country where the slug alone could be
// ambiguous) rather than guessed numeric IDs. The docs' own examples
// confirm premier-league/england and laliga/spain; the rest resolve at
// discovery time and simply don't sync if a slug isn't in the catalogue.
export const ODDSPAPI_LEAGUES = [
  { slug: 'premier-league', category: 'england', name: 'Premier League' },
  { slug: 'laliga', category: 'spain', name: 'La Liga' },
  { slug: 'serie-a', category: 'italy', name: 'Serie A' },
  { slug: 'bundesliga', category: 'germany', name: 'Bundesliga' },
  { slug: 'championship', category: 'england', name: 'Championship' },
];

// One bookmaker per odds call is the whole point of /odds-by-tournaments.
// SportyBet would be ideal for Franklin if his plan carries it — we ask
// /account what's actually on the key and pick from that, never guess.
export const BOOKMAKER_PREFERENCE = ['sportybet', 'pinnacle+30', 'pinnacle', 'bet365', '1xbet'];

export const oddspapiConfigured = () => Boolean(process.env.ODDSPAPI_KEY);
const monthOf = now => new Date(now).toISOString().slice(0, 7); // free quota resets 00:00 UTC on the 1st
const decode = v => (typeof v === 'string' ? JSON.parse(v) : v);

// --- Schema -------------------------------------------------------------
export async function ensureOddspapiTables(pool) {
  await pool.query(`CREATE TABLE IF NOT EXISTS oddspapi_fixtures (
    fixture_id VARCHAR(64) NOT NULL PRIMARY KEY,
    tournament_id INT NOT NULL,
    league VARCHAR(128) NOT NULL,
    category VARCHAR(128) NULL,
    home VARCHAR(191) NOT NULL,
    away VARCHAR(191) NOT NULL,
    kickoff DATETIME(3) NOT NULL,
    status_id INT NOT NULL DEFAULT 0,
    fetched_at DATETIME(3) NOT NULL,
    KEY idx_oddspapi_fixtures_kickoff (kickoff)
  ) ENGINE=InnoDB`);
  await pool.query(`CREATE TABLE IF NOT EXISTS oddspapi_odds (
    fixture_id VARCHAR(64) NOT NULL,
    market_id INT NOT NULL,
    outcome_id INT NOT NULL,
    market VARCHAR(32) NOT NULL,
    label VARCHAR(191) NOT NULL,
    line DECIMAL(6,2) NULL,
    odds DECIMAL(8,3) NOT NULL,
    probability DECIMAL(6,2) NOT NULL,
    bookmaker VARCHAR(64) NOT NULL,
    fetched_at DATETIME(3) NOT NULL,
    PRIMARY KEY (fixture_id, market_id, outcome_id),
    KEY idx_oddspapi_odds_fixture (fixture_id)
  ) ENGINE=InnoDB`);
  await pool.query(`CREATE TABLE IF NOT EXISTS oddspapi_state (
    id INT NOT NULL PRIMARY KEY,
    payload JSON NOT NULL,
    updated_at DATETIME(3) NOT NULL
  ) ENGINE=InnoDB`);
}

export async function loadOddspapiState(pool) {
  await ensureOddspapiTables(pool);
  const [rows] = await pool.execute('SELECT payload FROM oddspapi_state WHERE id=1');
  return rows.length ? decode(rows[0].payload) : {};
}

async function saveOddspapiState(pool, state) {
  await pool.execute(
    `INSERT INTO oddspapi_state (id, payload, updated_at) VALUES (?, ?, ?)
     ON DUPLICATE KEY UPDATE payload=VALUES(payload), updated_at=VALUES(updated_at)`,
    [1, JSON.stringify(state), new Date()]);
}

// --- Pure helpers (tested without any network) --------------------------

// Which of our leagues exist in the discovered catalogue, with their real
// tournament IDs. Slug must match; category breaks ties when present.
export function matchLeagues(tournaments) {
  const all = Array.isArray(tournaments) ? tournaments : [];
  return ODDSPAPI_LEAGUES.flatMap(want => {
    const bySlug = all.filter(t => t.tournamentSlug === want.slug);
    const exact = bySlug.find(t => t.categorySlug === want.category);
    const pick = exact || (bySlug.length === 1 ? bySlug[0] : null);
    return pick ? [{ ...want, tournamentId: pick.tournamentId,
      tournamentName: pick.tournamentName || want.name,
      categoryName: pick.categoryName || null }] : [];
  });
}

// Only the markets Franklin's rules allow, full-time, two-way, no player
// props: totals, both teams to score, double chance. Straight 1X2 is out
// by his first booking rule. Asian spreads stay out for now too — the docs
// don't state the handicap sign convention per outcome, and a mislabelled
// handicap leg is worse than one market fewer. Revisit once a live response
// shows bookmakerOutcomeId values we can verify against.
export function classifyMarket(market) {
  if (!market || market.sportId !== ODDSPAPI_SOCCER_ID || market.period !== 'fulltime'
      || market.playerProp || (market.outcomes || []).length !== 2) return null;
  const type = String(market.marketType || '').toLowerCase();
  const name = String(market.marketName || '').toLowerCase();
  if (type === 'bothteamsscore' || name.includes('both teams to score')) return 'btts';
  if (type === 'doublechance' || name.includes('double chance')) return 'doublechance';
  // Whole and half lines only. The first live slips carried Pinnacle
  // quarter lines (Over 2.75, Under 3.25) that SportyBet doesn't offer,
  // and a leg Franklin can't enter manually isn't a selection.
  if (type === 'totals' && Number(market.handicap) > 0
      && Number.isInteger(Number(market.handicap) * 2)) return 'totals';
  return null;
}

export function trimCatalogue(markets) {
  return (Array.isArray(markets) ? markets : []).flatMap(m => {
    const market = classifyMarket(m);
    return market ? [{ marketId: m.marketId, market, handicap: Number(m.handicap) || 0,
      outcomes: m.outcomes.map(o => ({ outcomeId: o.outcomeId, outcomeName: o.outcomeName })) }] : [];
  });
}

const DC_LABELS = { '1x': '1X double chance (home or draw)', 'x2': 'X2 double chance (draw or away)',
  '12': '12 double chance (home or away)', '1/x': '1X double chance (home or draw)',
  'x/2': 'X2 double chance (draw or away)', '1/2': '12 double chance (home or away)' };

export function outcomeLabel(market, handicap, outcomeName) {
  const raw = String(outcomeName || '').trim();
  const key = raw.toLowerCase().replace(/\s+/g, '');
  if (market === 'totals') return `${/under/i.test(raw) ? 'Under' : 'Over'} ${handicap} goals`;
  if (market === 'btts') return /no/i.test(raw) ? 'Both teams to score: No' : 'Both teams to score: Yes';
  return DC_LABELS[key] || `${raw} double chance`;
}

// One fixture's odds response -> the legs worth storing. De-vigs each
// two-way market so probabilities sum to 100 across the pair, keeps the
// main totals line plus the most balanced other line (the full ladder
// would just let the slip builder pick 1.05 legs), and drops anything
// suspended or inactive.
export function legsFromOddspapiFixture(fixture, catalogue, bookmaker) {
  const book = fixture?.bookmakerOdds?.[bookmaker];
  if (!book || book.suspended || book.bookmakerIsActive === false) return [];
  const byId = new Map(catalogue.map(m => [String(m.marketId), m]));
  const markets = [];
  for (const [marketId, data] of Object.entries(book.markets || {})) {
    const spec = byId.get(String(marketId));
    if (!spec || data.marketActive === false) continue;
    const priced = spec.outcomes.map(outcome => {
      const players = data.outcomes?.[String(outcome.outcomeId)]?.players || {};
      const entry = Object.values(players).find(p => p && p.active !== false && Number(p.price) > 1);
      return entry ? { ...outcome, price: Number(entry.price), mainLine: Boolean(entry.mainLine) } : null;
    });
    if (priced.some(p => !p)) continue; // half a market can't be de-vigged honestly
    const implied = priced.map(p => 1 / p.price);
    const total = implied.reduce((a, b) => a + b, 0);
    markets.push({ spec, mainLine: priced.some(p => p.mainLine),
      balance: Math.abs(implied[0] / total - 0.5),
      // A two-way double-chance market pairs 1X with a straight away win.
      // The pair still de-vigs honestly, but only the double-chance side
      // may become a leg — Franklin's first rule doesn't bend for a label.
      legs: priced.map((p, i) => ({ p, i }))
        .filter(({ p }) => spec.market !== 'doublechance'
          || DC_LABELS[String(p.outcomeName).toLowerCase().replace(/\s+/g, '')])
        .map(({ p, i }) => ({
        fixtureId: fixture.fixtureId, marketId: spec.marketId, outcomeId: p.outcomeId,
        market: spec.market,
        label: outcomeLabel(spec.market, spec.handicap, p.outcomeName),
        line: spec.market === 'totals' ? spec.handicap : null,
        odds: p.price, probability: Number((implied[i] / total * 100).toFixed(2)),
        bookmaker,
      })) });
  }
  const totals = markets.filter(m => m.spec.market === 'totals')
    .sort((a, b) => (b.mainLine - a.mainLine) || (a.balance - b.balance)).slice(0, 2);
  const rest = markets.filter(m => m.spec.market !== 'totals');
  // Double chance can arrive as one market per pair or several; keep at
  // most two markets per type so one game can't flood the pool.
  const kept = [...totals];
  for (const type of ['btts', 'doublechance']) {
    kept.push(...rest.filter(m => m.spec.market === type)
      .sort((a, b) => a.balance - b.balance).slice(0, type === 'btts' ? 1 : 2));
  }
  return kept.flatMap(m => m.legs);
}

export function pickBookmaker(account) {
  const sub = (account?.subscriptions || []).find(s => s.is_active) || account?.subscriptions?.[0];
  const slugs = Object.keys(sub?.bookmakers || {});
  return { subscription: sub || null,
    bookmaker: BOOKMAKER_PREFERENCE.find(s => slugs.includes(s)) || slugs[0] || null,
    available: slugs };
}

// How many billable requests we believe we've spent this month: our own
// counter, or OddsPapi's if it's higher (someone may have used the key
// elsewhere — their count is the one that 429s us).
export function requestsUsed(state, account, now = Date.now()) {
  const ours = state?.month === monthOf(now) ? Number(state.requestsThisMonth || 0) : 0;
  const theirs = Number(pickBookmaker(account).subscription?.request_count);
  return Math.max(ours, Number.isFinite(theirs) ? theirs : 0);
}

// --- The one place that calls OddsPapi -----------------------------------

export async function syncOddspapi(pool, {
  fetcher = fetch, key = process.env.ODDSPAPI_KEY, now = Date.now(),
  sleep = ms => new Promise(r => setTimeout(r, ms)),
  minHours = Number(process.env.ODDSPAPI_SYNC_MIN_HOURS || 20),
  force = false,
} = {}) {
  if (!key) return { configured: false, ran: false, reason: 'ODDSPAPI_KEY is not set in Vercel yet.' };
  const state = await loadOddspapiState(pool);
  const lastSync = Date.parse(state.lastSyncAt || '');
  // A sync that stored too little to use hasn't earned the daily window:
  // allow one more attempt the same day, then the window holds regardless.
  const thin = (Number(state.lastSync?.legsStored || 0) < 20 && !state.thinRetryUsed)
    || state.catalogue?.version !== ODDSPAPI_CATALOGUE_VERSION;
  if (!force && !thin && Number.isFinite(lastSync) && now - lastSync < minHours * 3600000) {
    return { configured: true, ran: false, reason: `Already synced ${Math.round((now - lastSync) / 3600000)}h ago; the daily window protects the quota.`,
      lastSyncAt: state.lastSyncAt, requestsThisMonth: state.requestsThisMonth || 0 };
  }
  // Quota-abuse guard (security audit 2026-12-22): this route is public so
  // a scheduler can drive it, which means anyone can poke it. A failed
  // attempt starts a 2-hour gap, and an in-progress claim blocks concurrent
  // pokes — without these, repeated failures spend billable calls until
  // the monthly ceiling trips and slips fall back to the bridge.
  const lastAttempt = Date.parse(state.lastAttemptAt || '');
  if (!force && state.lastError && Number.isFinite(lastAttempt) && now - lastAttempt < 2 * 3600000) {
    return { configured: true, ran: false,
      reason: 'The last sync attempt failed recently; the retry gap protects the monthly quota.',
      lastSyncAt: state.lastSyncAt || null, requestsThisMonth: state.requestsThisMonth || 0 };
  }
  const inProgress = Date.parse(state.syncInProgressAt || '');
  if (!force && Number.isFinite(inProgress) && now - inProgress < 15 * 60000) {
    return { configured: true, ran: false, reason: 'A sync is already in progress.',
      lastSyncAt: state.lastSyncAt || null, requestsThisMonth: state.requestsThisMonth || 0 };
  }
  // Claim before spending: record the attempt so concurrent instances and
  // immediate re-pokes see it. Cleared on success and failure below.
  await saveOddspapiState(pool, { ...state, lastAttemptAt: new Date(now).toISOString(),
    syncInProgressAt: new Date(now).toISOString() }).catch(() => {});

  let spent = 0;
  let lastCallAt = 0;
  const call = async (path, params = {}, { billable = true } = {}) => {
    const gap = MIN_CALL_GAP_MS - (Date.now() - lastCallAt);
    if (lastCallAt && gap > 0) await sleep(gap);
    lastCallAt = Date.now();
    const query = new URLSearchParams({ ...params, apiKey: key });
    let res;
    try {
      res = await fetcher(`${ODDSPAPI_BASE}${path}?${query}`, { signal: AbortSignal.timeout(30000) });
    } catch (error) {
      if (billable) spent += 1; // a processed call counts even when it fails; assume the worst
      throw new Error(`OddsPapi ${path} unreachable: ${error.name || 'network error'}`);
    }
    if (billable) spent += 1;
    if (!res.ok) {
      // Never echo the URL — it carries the key.
      const body = await res.text().catch(() => '');
      const error = new Error(`OddsPapi ${path} returned ${res.status}`);
      error.status = res.status;
      error.body = body;
      throw error;
    }
    return res.json();
  };

  const month = monthOf(now);
  const base = { ...state, month,
    requestsThisMonth: state.month === month ? Number(state.requestsThisMonth || 0) : 0 };
  try {
    const account = await call('/account', {}, { billable: false });
    const { subscription, bookmaker, available } = pickBookmaker(account);
    if (!bookmaker) throw new Error('OddsPapi account lists no bookmakers on this plan.');
    const limit = Math.min(Number(subscription?.request_limit) || ODDSPAPI_FREE_LIMIT, ODDSPAPI_MONTHLY_CEILING);
    const used = requestsUsed(base, account, now);

    const catalogueStale = !state.catalogue?.markets?.length || !state.catalogue?.leagues?.length
      || state.catalogue.version !== ODDSPAPI_CATALOGUE_VERSION
      || now - Date.parse(state.catalogue.fetchedAt || 0) > ODDSPAPI_CATALOGUE_MAX_AGE_DAYS * 86400000;
    const leagueCount = catalogueStale ? ODDSPAPI_LEAGUES.length : state.catalogue.leagues.length;
    // Fixtures per league + up to 3 batched odds calls (one per bookmaker
    // tried until a book yields a real pool; usually the first one does).
    const planned = (catalogueStale ? 2 : 0) + leagueCount + 3;
    if (used + planned > limit) {
      const stopped = { ...base, requestsThisMonth: used, requestLimit: subscription?.request_limit || ODDSPAPI_FREE_LIMIT,
        bookmaker, lastError: `Quota guard: ${used} used, a full sync needs ${planned}, ceiling ${limit}. Waiting for the reset on the 1st; slips fall back to the bridge.`,
        lastCheckedAt: new Date(now).toISOString() };
      await saveOddspapiState(pool, stopped);
      return { configured: true, ran: false, reason: stopped.lastError, requestsThisMonth: used };
    }

    let catalogue = state.catalogue;
    if (catalogueStale) {
      const tournaments = await call('/tournaments', { sportId: ODDSPAPI_SOCCER_ID, language: 'en' });
      const markets = await call('/markets', { language: 'en' });
      catalogue = { version: ODDSPAPI_CATALOGUE_VERSION,
        leagues: matchLeagues(tournaments), markets: trimCatalogue(markets),
        fetchedAt: new Date(now).toISOString() };
      if (!catalogue.leagues.length) throw new Error('None of Voltron\'s leagues matched the OddsPapi tournament catalogue by slug.');
      if (!catalogue.markets.length) throw new Error('OddsPapi market catalogue held no full-time totals/BTTS/double-chance markets.');
    }

    const from = new Date(now).toISOString();
    const to = new Date(now + ODDSPAPI_WINDOW_DAYS * 86400000).toISOString();
    const fetchedAt = new Date(now);
    let fixturesStored = 0, legsStored = 0;
    const emptyLeagues = [];
    const known = new Set();
    const leaguesWithFixtures = [];
    for (const league of catalogue.leagues) {
      let fixtures;
      try {
        fixtures = await call('/fixtures', { tournamentId: league.tournamentId,
          from, to, statusId: 0, hasOdds: 'true', language: 'en' });
      } catch (error) {
        // A league on its winter break is a normal outcome, not a sync
        // failure: OddsPapi answers 404 FIXTURE_NOT_FOUND when the window
        // holds nothing for that league (Christmas week, 2026-12-22, the
        // sync died on the first empty league and priced nothing). Treat
        // it as zero fixtures and keep going; any other error still stops
        // the sync honestly.
        if (error.status === 404 && /FIXTURE_NOT_FOUND/.test(error.body || error.message)) {
          emptyLeagues.push(league.name);
          continue;
        }
        throw error;
      }
      const upcoming = (Array.isArray(fixtures) ? fixtures : [])
        .filter(f => f.fixtureId && f.participant1Name && f.participant2Name
          && Date.parse(f.startTime) > now && (f.statusId ?? 0) === 0);
      if (!upcoming.length) { emptyLeagues.push(league.name); continue; } // keep last good data, and don't price an empty league
      leaguesWithFixtures.push(league);
      for (const f of upcoming) {
        known.add(f.fixtureId);
        await pool.execute(
          `INSERT INTO oddspapi_fixtures (fixture_id, tournament_id, league, category, home, away, kickoff, status_id, fetched_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON DUPLICATE KEY UPDATE tournament_id=VALUES(tournament_id), league=VALUES(league),
             category=VALUES(category), home=VALUES(home), away=VALUES(away),
             kickoff=VALUES(kickoff), status_id=VALUES(status_id), fetched_at=VALUES(fetched_at)`,
          [f.fixtureId, league.tournamentId, league.name, f.categoryName || league.categoryName,
            f.participant1Name, f.participant2Name, new Date(f.startTime), 0, fetchedAt]);
        fixturesStored += 1;
      }
    }
    if (!leaguesWithFixtures.length) {
      // Nothing anywhere in the window: fail honestly and keep the last
      // good sync's timestamp, so stored data keeps its real age on the
      // page and the bridge fallback says why. Marking this a sync would
      // dress stale odds as fresh.
      throw new Error(`OddsPapi returned no fixtures in the next ${ODDSPAPI_WINDOW_DAYS} days for ${emptyLeagues.join(', ') || 'any league'} — likely a thin calendar (winter break). Stored data and its age are unchanged; slips use the bridge fallback.`);
    }
    let chosenBook = bookmaker;
    const bookAttempts = [];
    if (leaguesWithFixtures.length) {
      // One call prices every league that has games (max 5 tournamentIds).
      // First live sync (2026-12-20) taught us why this loops: SportyBet is
      // on Franklin's key, which is ideal, but it priced only 12 legs across
      // 38 fixtures — too thin to build a slip. So we walk the preference
      // list until a book yields a real pool, one request per extra book,
      // and record what each book actually returned.
      // Yesterday's winner goes first. SportyBet stays top of the
      // preference list, but paying a request every morning to rediscover
      // that it priced two games isn't judicious; if the remembered book
      // ever goes thin, the walk re-checks the rest in preference order.
      const ordered = [...BOOKMAKER_PREFERENCE.filter(s => available.includes(s)),
        ...available.filter(s => !BOOKMAKER_PREFERENCE.includes(s))];
      const remembered = state.bookmaker && available.includes(state.bookmaker)
        && Number(state.lastSync?.legsStored || 0) >= 20 ? state.bookmaker : null;
      const candidates = [...new Set([remembered, ...ordered].filter(Boolean))].slice(0, 3);
      let legs = [];
      for (const candidate of candidates) {
        const odds = await call('/odds-by-tournaments',
          { tournamentIds: leaguesWithFixtures.map(l => l.tournamentId).join(','),
            bookmaker: candidate, language: 'en' });
        const rows = Array.isArray(odds) ? odds : odds?.fixtures || [];
        const matched = rows.filter(f => known.has(f.fixtureId));
        const found = matched.flatMap(f => legsFromOddspapiFixture(f, catalogue.markets, candidate));
        const marketIds = new Set(matched.flatMap(f =>
          Object.keys(f.bookmakerOdds?.[candidate]?.markets || {})));
        bookAttempts.push({ bookmaker: candidate, fixturesReturned: rows.length,
          fixturesMatched: matched.length,
          fixturesWithBook: matched.filter(f => f.bookmakerOdds?.[candidate]).length,
          marketIdsSeen: marketIds.size,
          catalogueMarketsSeen: [...marketIds].filter(id =>
            catalogue.markets.some(m => String(m.marketId) === id)).length,
          legs: found.length,
          gamesPriced: new Set(found.map(l => l.fixtureId)).size });
        if (found.length > legs.length) { legs = found; chosenBook = candidate; }
        if (new Set(legs.map(l => l.fixtureId)).size >= 10) break; // a real pool; stop spending
      }
      if (!legs.length) {
        // Fixtures without a single usable price is a failure to name, not
        // a sync to celebrate — and yesterday's odds stay exactly as they are.
        throw new Error(`OddsPapi returned ${fixturesStored} fixtures but no usable totals/BTTS/double-chance odds from ${candidates.join(', ')}.`);
      }
      // Replace odds only for fixtures this sync actually priced, so a
      // thin response can't wipe yesterday's still-valid legs elsewhere.
      const priced = [...new Set(legs.map(l => l.fixtureId))];
      await pool.execute(
        `DELETE FROM oddspapi_odds WHERE fixture_id IN (${priced.map(() => '?').join(',')})`, priced);
      for (const leg of legs) {
        await pool.execute(
          `INSERT INTO oddspapi_odds (fixture_id, market_id, outcome_id, market, label, line, odds, probability, bookmaker, fetched_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON DUPLICATE KEY UPDATE market=VALUES(market), label=VALUES(label), line=VALUES(line),
             odds=VALUES(odds), probability=VALUES(probability), bookmaker=VALUES(bookmaker),
             fetched_at=VALUES(fetched_at)`,
          [leg.fixtureId, leg.marketId, leg.outcomeId, leg.market, leg.label, leg.line,
            leg.odds, leg.probability, leg.bookmaker, fetchedAt]);
        legsStored += 1;
      }
    }
    // Housekeeping: fixtures long finished don't need to live here forever.
    await pool.execute('DELETE FROM oddspapi_odds WHERE fixture_id IN (SELECT fixture_id FROM oddspapi_fixtures WHERE kickoff < ?)',
      [new Date(now - 2 * 86400000)]).catch(() => {});
    await pool.execute('DELETE FROM oddspapi_fixtures WHERE kickoff < ?',
      [new Date(now - 2 * 86400000)]).catch(() => {});

    const next = { ...base, catalogue, bookmaker: chosenBook, bookmakersAvailable: available,
      thinRetryUsed: thin && Number.isFinite(lastSync) && now - lastSync < minHours * 3600000,
      requestsThisMonth: used + spent,
      requestLimit: subscription?.request_limit || ODDSPAPI_FREE_LIMIT,
      lastSyncAt: fetchedAt.toISOString(), lastError: null, syncInProgressAt: null,
      lastSync: { fixturesStored, legsStored, requestsSpent: spent, emptyLeagues, bookAttempts,
        leagues: catalogue.leagues.map(l => l.name) } };
    await saveOddspapiState(pool, next);
    return { configured: true, ran: true, ...next.lastSync, bookmaker: chosenBook,
      requestsThisMonth: next.requestsThisMonth, requestLimit: next.requestLimit,
      lastSyncAt: next.lastSyncAt };
  } catch (error) {
    // Record what we spent even when the sync dies halfway — the counter
    // has to stay honest or the guard is theatre.
    const failed = { ...base, requestsThisMonth: base.requestsThisMonth + spent,
      lastError: error.message, lastCheckedAt: new Date(now).toISOString(),
      lastAttemptAt: new Date(now).toISOString(), syncInProgressAt: null };
    await saveOddspapiState(pool, failed).catch(() => {});
    return { configured: true, ran: false, error: error.message,
      requestsSpent: spent, requestsThisMonth: failed.requestsThisMonth };
  }
}

// --- DB-only reads --------------------------------------------------------

export async function oddspapiLegs(pool, { now = Date.now() } = {}) {
  await ensureOddspapiTables(pool);
  const [rows] = await pool.execute(
    `SELECT f.fixture_id, f.league, f.home, f.away, f.kickoff,
            o.market, o.label, o.odds, o.probability, o.bookmaker, o.fetched_at
     FROM oddspapi_fixtures f JOIN oddspapi_odds o ON o.fixture_id = f.fixture_id
     WHERE f.kickoff > ? AND f.kickoff < ? AND f.status_id = 0
     ORDER BY f.kickoff`,
    [new Date(now), new Date(now + ODDSPAPI_WINDOW_DAYS * 86400000 + 86400000)]);
  return rows.map(r => ({
    fixtureId: `oddspapi:${r.fixture_id}`, sport: 'soccer', league: r.league,
    home: r.home, away: r.away, kickoff: new Date(r.kickoff).toISOString(),
    kind: 'prematch', market: r.market, label: r.label,
    odds: Number(r.odds), probability: Number(r.probability), bookmaker: r.bookmaker,
    fetchedAt: new Date(r.fetched_at).toISOString(),
  }));
}

export function oddspapiStatus(state, { configured = oddspapiConfigured(), now = Date.now() } = {}) {
  const lastSyncAt = state?.lastSyncAt || null;
  return { configured,
    note: configured ? undefined : 'ODDSPAPI_KEY is not set in Vercel yet — slips are coming from The Odds API bridge.',
    bookmaker: state?.bookmaker || null,
    bookmakersAvailable: state?.bookmakersAvailable || [],
    leagues: state?.catalogue?.leagues?.map(l => l.name) || [],
    lastSyncAt,
    dataAgeHours: lastSyncAt ? Number(((now - Date.parse(lastSyncAt)) / 3600000).toFixed(1)) : null,
    lastSync: state?.lastSync || null,
    lastError: state?.lastError || null,
    usage: { month: state?.month || monthOf(now),
      requestsThisMonth: state?.month === monthOf(now) ? Number(state?.requestsThisMonth || 0) : 0,
      requestLimit: state?.requestLimit || ODDSPAPI_FREE_LIMIT,
      ceiling: ODDSPAPI_MONTHLY_CEILING } };
}

// Slips from the database when OddsPapi data is fresh and can actually
// build one; otherwise the existing bridge, labelled as the fallback it is.
export async function dailySelections(pool, { bridge, now = Date.now(), configured = oddspapiConfigured() } = {}) {
  let state = {};
  try { state = await loadOddspapiState(pool); } catch { /* DB hiccup: bridge still serves */ }
  const status = oddspapiStatus(state, { configured, now });
  const fresh = status.dataAgeHours != null && status.dataAgeHours <= ODDSPAPI_FRESH_HOURS;
  if (fresh) {
    const legs = await oddspapiLegs(pool, { now }).catch(() => []);
    if (legs.length) {
      const { slips } = buildDailySlips(legs, { now });
      if (slips.length) {
        const missing = SLIP_PROFILES.filter(p => !slips.some(s => s.id === p.id)).map(p => p.label);
        return { oddspapi: status, selections: {
          slips, ladder: buildOddsLadder(legs, { now }), ticket: buildBridgeTicket(legs, { now }),
          legsConsidered: legs.length,
          leagues: [...new Set(legs.map(l => l.league))],
          fetchedAt: status.lastSyncAt,
          source: `OddsPapi daily fixtures stored in Voltron's database (${status.bookmaker || 'one bookmaker'} odds, synced once a day; ${status.usage.requestsThisMonth}/${status.usage.requestLimit} requests used this month)`,
          note: 'Daily manual slips from OddsPapi fixtures and odds held in the database (totals, both teams to score, double chance — pre-match only, so nothing here is a live slip). '
            + 'No straight home/away, combined 3.00+, today-first. Enter your choice manually in SportyBet when no verified code is shown; its odds will differ slightly from these.'
            + (missing.length ? ` No ${missing.join(' or ')} slip today: the stored leagues do not have enough qualifying games for another distinct slip under the rules.` : ''),
        } };
      }
    }
  }
  const selections = bridge ? await bridge() : null;
  const fallbackReason = !configured ? 'ODDSPAPI_KEY not set yet'
    : !status.lastSyncAt ? 'no OddsPapi sync has stored data yet'
    : !fresh ? `stored OddsPapi data is ${status.dataAgeHours}h old`
    : 'stored OddsPapi data could not build a slip under the rules';
  return { oddspapi: { ...status, fallbackReason },
    selections: selections ? { ...selections,
      source: `${selections.source} — fallback (${fallbackReason})` } : null };
}
