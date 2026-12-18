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
  { key: 'basketball_nba', sport: 'basketball', name: 'NBA' },
];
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

export function buildBridgeTicket(legs, { minLegs = 5, maxLegs = 8, minCombinedOdds = 3 } = {}) {
  const pool = legs.filter(l => l.kind === 'prematch' && l.odds >= 1.2 && l.odds <= 2.2)
    .sort((a, b) => b.probability - a.probability);
  const chosen = [], used = new Set();
  for (const leg of pool) {
    if (used.has(leg.fixtureId) || chosen.length >= maxLegs) continue;
    // Prefer the strongest leg per game, but keep adding games until the
    // combined odds clear Frankin's 3.00 minimum.
    chosen.push(leg); used.add(leg.fixtureId);
    const combined = chosen.reduce((a, l) => a * l.odds, 1);
    if (chosen.length >= minLegs && combined >= minCombinedOdds) break;
  }
  const combinedOdds = chosen.reduce((a, l) => a * l.odds, 1);
  if (chosen.length < minLegs || combinedOdds < minCombinedOdds) return null;
  return { legs: chosen, combinedOdds: Number(combinedOdds.toFixed(2)),
    kind: 'prematch', bookingCode: null,
    note: 'Selections only — enter them manually in SportyBet. No booking code until SportyBet grants official access. Odds will differ slightly on SportyBet.' };
}

export async function bridgeSelections({ fetcher = fetch, key = process.env.ODDS_API_KEY } = {}) {
  if (!key) return null;
  // 12-hour TTL: 4 leagues x 2 markets = 8 credits a refresh, ~2/day,
  // inside the 500-credit free month. Failure backoff protects the quota.
  return cached('bridge:selections',
    { ttlSeconds: 43200, staleSeconds: 172800, failureSeconds: 3600 }, async () => {
      const legs = [];
      for (const league of BRIDGE_LEAGUES) {
        const url = `https://api.the-odds-api.com/v4/sports/${league.key}/odds/?apiKey=${encodeURIComponent(key)}&regions=eu&markets=spreads,totals&oddsFormat=decimal`;
        const res = await fetcher(url, { signal: AbortSignal.timeout(15000) });
        if (!res.ok) continue;
        legs.push(...legsFromOdds(await res.json(), league));
      }
      if (!legs.length) throw Object.assign(new Error('The Odds API returned no usable markets.'), { status: 502 });
      return { ticket: buildBridgeTicket(legs), legsConsidered: legs.length,
        leagues: BRIDGE_LEAGUES.map(l => l.name), fetchedAt: new Date().toISOString(),
        source: 'The Odds API free bridge (spreads + totals, refreshed at most twice a day)' };
    }).catch(() => null);
}
