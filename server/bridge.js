// Narrow licensed free-API bridge while official SportyBet access is pursued.
// football-data.org (free, 12 competitions, delayed scores, no odds) keeps
// fixtures current; The Odds API free (500 credits/month) supplies spreads +
// totals for a short league list, refreshed at most twice a day. Selections
// are entered manually in SportyBet: this module never issues a booking code.
// No keys configured = graceful no-op, existing behaviour unchanged.
import { cached } from './cache.js';

export const BRIDGE_LEAGUES = [
  { key: 'soccer_epl', sport: 'soccer', name: 'Premier League' },
  { key: 'soccer_spain_la_liga', sport: 'soccer', name: 'La Liga' },
  { key: 'soccer_italy_serie_a', sport: 'soccer', name: 'Serie A' },
  { key: 'soccer_germany_bundesliga', sport: 'soccer', name: 'Bundesliga' },
  { key: 'soccer_efl_champ', sport: 'soccer', name: 'Championship' },
  { key: 'basketball_nba', sport: 'basketball', name: 'NBA' },
];
// 6 leagues x 2 markets x 1 region = 12 credits a refresh. A 20-hour cache
// averages 1.2 refreshes/day = 14.4 credits/day, about 432/month, inside
// the 500-credit free quota with headroom for failures/manual redeploys.
export const BRIDGE_CREDITS_PER_REFRESH = BRIDGE_LEAGUES.length * 2;
export const BRIDGE_SELECTIONS_TTL_SECONDS = 20 * 3600;
export const bridgeConfigured = () => ({
  fixtures: Boolean(process.env.FOOTBALL_DATA_TOKEN),
  selections: Boolean(process.env.ODDS_API_KEY),
});

const STATES = { SCHEDULED: 'pre', TIMED: 'pre', IN_PLAY: 'in', PAUSED: 'in',
  FINISHED: 'post', AWARDED: 'post' };

export function mapFootballData(payload, now = Date.now()) {
  return (payload?.matches || []).flatMap(m => {
    const state = STATES[m.status];
    if (!state || !m.homeTeam?.name || !m.awayTeam?.name || !m.utcDate) return [];
    return [{
      id: `football-data:${m.id}`, providerId: String(m.id), provider: 'football-data',
      sport: 'soccer', league: m.competition?.name || 'Other',
      leagueId: String(m.competition?.id || 'other'), country: m.area?.name || null, leagueSlug: null,
      home: m.homeTeam.name, away: m.awayTeam.name,
      homeId: String(m.homeTeam.id || ''), awayId: String(m.awayTeam.id || ''),
      kickoff: new Date(m.utcDate).toISOString(), state,
      status: state === 'in' ? 'In play · delayed score' : state === 'post' ? 'Finished' : 'Scheduled',
      homeScore: m.score?.fullTime?.home ?? null, awayScore: m.score?.fullTime?.away ?? null,
      neutralSite: false, bridge: true,
      sourceUrl: 'https://www.football-data.org/',
    }];
  });
}

const shiftDate = (date, days) => new Date(Date.parse(date) + days * 86400000)
  .toISOString().slice(0, 10);
const lagosDate = iso => new Intl.DateTimeFormat('en-CA',
  { timeZone: 'Africa/Lagos', year: 'numeric', month: '2-digit', day: '2-digit' })
  .format(new Date(iso));

// Merge current bridge soccer into a stale SportyBet board without dropping
// its basketball: bridge replaces stale soccer, saved basketball stays and
// keeps its age notice. Live merges only in-play bridge fixtures.
export function mergeBridgeBoard(saved, bridge, { live = false } = {}) {
  const bridgeRows = (bridge?.fixtures || []).filter(f => !live || f.state === 'in');
  if (!bridgeRows.length) return null;
  const kept = (saved?.fixtures || []).filter(f => f.sport !== 'soccer');
  const errors = [...(bridge.errors || [])];
  if (kept.length && saved?.snapshotAgeMinutes != null) {
    errors.push(`Basketball below is the last saved SportyBet board from ${saved.snapshotAgeMinutes} minute${saved.snapshotAgeMinutes === 1 ? '' : 's'} ago — SportyBet is rate-limiting us.`);
  }
  return { ...bridge, fixtures: [...bridgeRows, ...kept], errors,
    source: kept.length ? 'football-data.org bridge soccer + saved SportyBet basketball'
      : bridge.source };
}

export async function bridgeFixtures(date, { fetcher = fetch, token = process.env.FOOTBALL_DATA_TOKEN } = {}) {
  if (!token) return null;
  return cached('bridge:fixtures:v2:' + date,
    { ttlSeconds: 900, staleSeconds: 21600, failureSeconds: 600 }, async () => {
      // football-data.org v4 treats dateTo as EXCLUSIVE, so dateFrom=dateTo
      // is an empty range and the bridge silently returned no fixtures.
      // Query a window around the Lagos date and filter to that date.
      const res = await fetcher(
        `https://api.football-data.org/v4/matches?dateFrom=${shiftDate(date, -1)}&dateTo=${shiftDate(date, 1)}`,
        { headers: { 'X-Auth-Token': token }, signal: AbortSignal.timeout(12000) });
      if (!res.ok) throw Object.assign(new Error(`football-data.org ${res.status}`), { status: 502 });
      const fixtures = mapFootballData(await res.json())
        .filter(f => lagosDate(f.kickoff) === date);
      return { date, fixtures, errors: ['SportyBet data is unavailable right now — showing current fixtures from football-data.org (free bridge, 12 competitions, delayed scores, no odds).'],
        source: 'football-data.org bridge (delayed scores)', bridge: true,
        fetchedAt: new Date().toISOString(), timezone: 'Africa/Lagos' };
    }).catch(() => null);
}

// De-vig a two-way market so probabilities sum to 100 across the pair.
export function legsFromOdds(events, league, now = Date.now()) {
  const legs = [];
  for (const event of events || []) {
    if (Date.parse(event.commence_time) <= now) continue; // pre-match only, never mixed with live
    const book = (event.bookmakers || []).find(b => (b.markets || []).length);
    if (!book) continue;
    for (const market of book.markets) {
      if (!['spreads', 'totals'].includes(market.key)) continue; // no straight home/away
      const outcomes = (market.outcomes || []).filter(o => Number(o.price) > 1);
      if (outcomes.length !== 2) continue;
      const implied = outcomes.map(o => 1 / o.price);
      const total = implied.reduce((a, b) => a + b, 0);
      outcomes.forEach((o, i) => {
        const line = o.point != null ? ` ${o.point > 0 && market.key === 'spreads' ? '+' : ''}${o.point}` : '';
        legs.push({
          fixtureId: `odds-api:${event.id}`, sport: league.sport, league: league.name,
          home: event.home_team, away: event.away_team, kickoff: event.commence_time,
          kind: 'prematch', market: market.key,
          label: market.key === 'totals' ? `${o.name}${line} goals/points` : `${o.name}${line} handicap`,
          odds: Number(o.price), probability: implied[i] / total * 100, bookmaker: book.title,
        });
      });
    }
  }
  return legs;
}

const DAY_MS = 86400000;
// How soon a leg kicks off, in Lagos terms: 0 = today, 1 = within 48 hours,
// 2 = within a week, 3 = further out. A Saturday ticket must be built from
// Saturday games when they exist, never padded with fixtures weeks away
// just because their market probability is a point higher.
export function kickoffTier(kickoff, now = Date.now()) {
  const at = Date.parse(kickoff);
  if (!Number.isFinite(at) || at <= now) return -1; // started: no longer pre-match
  if (lagosDate(kickoff) === lagosDate(new Date(now).toISOString())) return 0;
  if (at - now <= 2 * DAY_MS) return 1;
  if (at - now <= 7 * DAY_MS) return 2;
  return 3;
}

const WINDOWS = [
  { tier: 0, label: 'Today (Africa/Lagos)' },
  { tier: 1, label: 'Today + next 48 hours' },
  { tier: 2, label: 'Next 7 days' },
  { tier: 3, label: 'Further ahead — no near-term ticket cleared the rules' },
];

function tryWindow(pool, { minLegs, maxLegs, minCombinedOdds }) {
  // Strongest leg per game, soonest games first, then market probability.
  const best = new Map();
  for (const leg of pool) {
    const current = best.get(leg.fixtureId);
    if (!current || leg.probability > current.probability) best.set(leg.fixtureId, leg);
  }
  const ranked = [...best.values()].sort((a, b) =>
    a.tier - b.tier || b.probability - a.probability || Date.parse(a.kickoff) - Date.parse(b.kickoff));
  const chosen = [];
  const combined = () => chosen.reduce((a, l) => a * l.odds, 1);
  for (const leg of ranked) {
    if (chosen.length >= maxLegs) break;
    chosen.push(leg);
    if (chosen.length >= minLegs && combined() >= minCombinedOdds) break;
  }
  // Too short on combined odds: add, then swap in, the highest-odds legs
  // left in this window (soonest first) until the minimum clears.
  const rest = ranked.filter(l => !chosen.includes(l))
    .sort((a, b) => a.tier - b.tier || b.odds - a.odds);
  while (chosen.length >= minLegs && combined() < minCombinedOdds && rest.length) {
    if (chosen.length < maxLegs) { chosen.push(rest.shift()); continue; }
    const weakest = chosen.reduce((a, l) => (l.odds < a.odds ? l : a));
    if (rest[0].odds <= weakest.odds) break;
    chosen.splice(chosen.indexOf(weakest), 1, rest.shift());
  }
  if (chosen.length < minLegs || combined() < minCombinedOdds) return null;
  return chosen.sort((a, b) => Date.parse(a.kickoff) - Date.parse(b.kickoff));
}

export function buildBridgeTicket(legs, { minLegs = 5, maxLegs = 8, minCombinedOdds = 3, now = Date.now() } = {}) {
  const pool = legs
    .filter(l => l.kind === 'prematch' && l.odds >= 1.2 && l.odds <= 2.2)
    .map(l => ({ ...l, tier: kickoffTier(l.kickoff, now) }))
    .filter(l => l.tier >= 0);
  for (const window of WINDOWS) {
    const chosen = tryWindow(pool.filter(l => l.tier <= window.tier),
      { minLegs, maxLegs, minCombinedOdds });
    if (!chosen) continue;
    const todayLegs = chosen.filter(l => l.tier === 0).length;
    const combinedOdds = chosen.reduce((a, l) => a * l.odds, 1);
    return { legs: chosen.map(({ tier, ...leg }) => leg),
      combinedOdds: Number(combinedOdds.toFixed(2)),
      kind: 'prematch', bookingCode: null,
      window: window.label, todayLegs,
      note: (window.tier === 0
        ? 'All legs kick off today (Africa/Lagos). '
        : `A today-only ticket could not reach ${minLegs} games at ${minCombinedOdds.toFixed(2)}+ combined odds, so this is the best near-term alternative (${window.label.toLowerCase()}); check each kickoff date before booking. `)
        + 'Selections only — enter them manually in SportyBet. No booking code until SportyBet grants official access. Odds will differ slightly on SportyBet.' };
  }
  return null;
}

export async function bridgeSelections({ fetcher = fetch, key = process.env.ODDS_API_KEY, now = Date.now() } = {}) {
  if (!key) return null;
  // Cache the legs, not the finished ticket: the ticket is rebuilt on every
  // read so legs that have since kicked off drop out and "today" is always
  // today in Lagos, even when the odds snapshot is hours old. The v2 key
  // also busts the pre-fix cached ticket on deploy.
  const snapshot = await cached('bridge:selections:v2',
    { ttlSeconds: BRIDGE_SELECTIONS_TTL_SECONDS, staleSeconds: 172800, failureSeconds: 3600 }, async () => {
      const legs = [];
      for (const league of BRIDGE_LEAGUES) {
        const url = `https://api.the-odds-api.com/v4/sports/${league.key}/odds/?apiKey=${encodeURIComponent(key)}&regions=eu&markets=spreads,totals&oddsFormat=decimal`;
        const res = await fetcher(url, { signal: AbortSignal.timeout(15000) });
        if (!res.ok) continue;
        legs.push(...legsFromOdds(await res.json(), league));
      }
      if (!legs.length) throw Object.assign(new Error('The Odds API returned no usable markets.'), { status: 502 });
      return { legs, legsConsidered: legs.length,
        leagues: BRIDGE_LEAGUES.map(l => l.name),
        creditsPerRefresh: BRIDGE_CREDITS_PER_REFRESH,
        fetchedAt: new Date().toISOString(),
        source: 'The Odds API free bridge (spreads + totals, today-first, refreshed about daily within the free quota)' };
    }).catch(() => null);
  if (!snapshot) return null;
  const { legs, ...rest } = snapshot;
  return { ...rest, ticket: buildBridgeTicket(legs, { now }) };
}
