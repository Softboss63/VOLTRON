const BASE = 'https://site.api.espn.com/apis/site/v2/sports/';
export const dayOf = value => new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Lagos' }).format(new Date(value));
export const today = () => dayOf(Date.now());
const compact = date => date.replaceAll('-', '');
export function validDate(date) {
  return typeof date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(date)
    && Number.isFinite(Date.parse(date)) && new Date(date).toISOString().slice(0, 10) === date;
}
export const shiftDay = (date, offset) => new Date(Date.parse(`${date}T12:00:00Z`) + offset * 86400000).toISOString().slice(0, 10);
const soccerLeagues = {
  'English Premier League': 'eng.1', 'English League Championship': 'eng.2',
  'English League One': 'eng.3', 'English League Two': 'eng.4',
  'EFL League One': 'eng.3', 'EFL League Two': 'eng.4', 'EFL Championship': 'eng.2',
  'German Cup': 'ger.dfb_pokal', 'KNVB Beker': 'ned.knvb',
  'Bolivian Liga Profesional': 'bol.1', 'Scottish Premiership': 'sco.1',
  'National League': 'eng.5',
  'Spanish LALIGA': 'esp.1', 'Spanish LaLiga': 'esp.1', 'Spanish La Liga': 'esp.1',
  'Italian Serie A': 'ita.1', 'German Bundesliga': 'ger.1', 'French Ligue 1': 'fra.1',
  'UEFA Champions League': 'uefa.champions', 'UEFA Europa League': 'uefa.europa',
  'UEFA Conference League': 'uefa.europa.conf', 'Copa del Rey': 'esp.copa_del_rey',
  'Coppa Italia': 'ita.coppa_italia', 'German DFB Pokal': 'ger.dfb_pokal',
  'English FA Cup': 'eng.fa', 'English Carabao Cup': 'eng.league_cup',
  'Portuguese Primeira Liga': 'por.1', 'Dutch Eredivisie': 'ned.1',
  'MLS': 'usa.1', 'Major League Soccer': 'usa.1', 'Saudi Pro League': 'ksa.1',
  'Brazilian Serie A': 'bra.1', 'Argentine Liga Profesional de Fútbol': 'arg.1',
  'FIFA World Cup': 'fifa.world', 'Africa Cup of Nations': 'caf.nations',
  'CONMEBOL Libertadores': 'conmebol.libertadores',
};
const basketballFeeds = [['nba', 'NBA'], ['wnba', 'WNBA'], ['mens-college-basketball', 'NCAA Men'], ['womens-college-basketball', 'NCAA Women']];
const score = value => {
  const raw = typeof value === 'object' ? value?.value : value;
  return raw == null || raw === '' || !Number.isFinite(Number(raw)) ? null : Number(raw);
};
export function normalizeEvent(event, sport, context = {}) {
  const c = event.competitions?.[0];
  const home = c?.competitors?.find(t => t.homeAway === 'home');
  const away = c?.competitors?.find(t => t.homeAway === 'away');
  if (!event.id || !home?.team?.id || !away?.team?.id || !Number.isFinite(Date.parse(event.date))) return null;
  const status = c.status || event.status || {};
  const league = context.league || c.altGameNote?.split(',')[0] || 'Other soccer';
  const linked = event.links?.map(l => l.href?.match(/\/league\/([a-z0-9._-]+)/)?.[1]).find(Boolean);
  const leagueSlug = context.leagueSlug || linked || soccerLeagues[league] || null;
  const leagueId = context.leagueId || `${sport}:${event.uid?.match(/~l:([^~]+)/)?.[1] || leagueSlug || league}`;
  const special = /postpon|cancel|suspend|delay|abandon/i.test(status.type?.name || '');
  const state = special ? 'paused' : status.type?.completed ? 'post' : status.type?.state || 'pre';
  return {
    id: `espn:${sport}:${event.id}`, providerId: String(event.id), provider: 'espn', sport,
    league, leagueId, leagueSlug, season: event.season?.year || context.season,
    home: home.team.displayName, away: away.team.displayName,
    homeId: String(home.team.id), awayId: String(away.team.id), kickoff: new Date(event.date).toISOString(),
    state, status: status.type?.shortDetail || status.type?.description || 'Scheduled',
    clock: state === 'in' ? status.displayClock : null, period: status.period || null,
    homeScore: state === 'pre' ? null : score(home.score), awayScore: state === 'pre' ? null : score(away.score),
    neutralSite: c.neutralSite === true,
    // Soccer final scores after extra time/penalties cannot train a 90-minute model.
    regulationComplete: sport !== 'soccer' || !/extra|penalt|aet|shootout/i.test(`${status.type?.name} ${status.type?.description} ${status.type?.detail}`),
    sourceUrl: event.links?.find(l => /^https:\/\/(www\.)?espn\.com\//.test(l.href))?.href || 'https://www.espn.com/',
  };
}

export function createLiveFeed({ fetcher = fetch } = {}) {
  const cache = new Map(), pending = new Map();
  let queue = Promise.resolve();
  async function get(path, ttl) {
    const hit = cache.get(path);
    if (hit && Date.now() - hit.time < ttl) return hit.data;
    if (pending.has(path)) return pending.get(path);
    // Serialize provider calls; deduplicate and cache across fixtures and browsers.
    const request = queue.then(async () => {
      const response = await fetcher(BASE + path, { signal: AbortSignal.timeout(15000) });
      if (!response.ok) throw new Error(`ESPN returned HTTP ${response.status}`);
      const data = await response.json();
      if (!Array.isArray(data.events)) throw new Error('ESPN returned an invalid events response');
      if (data.events.length >= 1000) throw new Error('ESPN result limit reached; coverage is incomplete');
      cache.set(path, { data, time: Date.now() });
      if (cache.size > 500) cache.delete(cache.keys().next().value);
      return data;
    });
    pending.set(path, request);
    queue = request.catch(() => {}).then(() => new Promise(resolve => setTimeout(resolve, 100)));
    try { return await request; } finally { pending.delete(path); }
  }
  async function daily(date) {
    const rows = new Map(), errors = [];
    const feeds = [['soccer', 'all', null], ...basketballFeeds.map(([slug, name]) => ['basketball', slug, name])];
    // ESPN basketball uses US schedule dates. Include yesterday, then filter by Lagos day.
    const results = await Promise.allSettled(feeds.flatMap(([sport, slug, name]) => [shiftDay(date, -1), date].map(async d => {
      const data = await get(`${sport}/${slug}/scoreboard?dates=${compact(d)}&limit=1000`, 30000);
      return data.events.map(e => normalizeEvent(e, sport, sport === 'basketball' ? { league: name, leagueSlug: slug } : {})).filter(Boolean);
    })));
    results.forEach((result, i) => {
      if (result.status === 'rejected') { errors.push(`${feeds[Math.floor(i / 2)][2] || 'Soccer'}: ${result.reason.message}`); return; }
      result.value.filter(f => dayOf(f.kickoff) === date).forEach(f => rows.set(f.id, f));
    });
    if (results.every(r => r.status === 'rejected')) throw new Error('All live-score feeds are unavailable. Please retry.');
    return { fixtures: [...rows.values()], errors, date, source: 'ESPN public scoreboards', fetchedAt: new Date().toISOString(),
      coverage: 'Soccer competitions returned by ESPN; basketball: NBA, WNBA, NCAA men and women. Public endpoints have no uptime guarantee.', timezone: 'Africa/Lagos' };
  }
  async function history(fixture) {
    if (!fixture.leagueSlug) throw new Error('Historical coverage is not available for this competition.');
    const context = { league: fixture.league, leagueId: fixture.leagueId, leagueSlug: fixture.leagueSlug, season: fixture.season };
    const schedule = async id => {
      const data = await get(`${fixture.sport}/${fixture.leagueSlug}/teams/${encodeURIComponent(id)}/schedule?season=${fixture.season}`, 3600000);
      return data.events.map(e => normalizeEvent(e, fixture.sport, context)).filter(g => g && g.state === 'post' && g.regulationComplete && !g.neutralSite
        && g.homeScore != null && g.awayScore != null && Date.parse(g.kickoff) < Math.min(Date.now(), Date.parse(fixture.kickoff))
        && !(fixture.sport === 'basketball' && eIsPreseason(data.events, g.providerId)));
    };
    const games = [...await schedule(fixture.homeId), ...await schedule(fixture.awayId)];
    // Opponent schedules broaden the league baseline beyond just the target pair.
    const opponents = [...new Set(games.flatMap(g => [g.homeId, g.awayId]))].filter(id => id !== fixture.homeId && id !== fixture.awayId).sort().slice(0, 4);
    for (const id of opponents) games.push(...await schedule(id));
    return [...new Map(games.map(g => [g.id, { ...g, status: 'FT' }])).values()];
  }
  return { daily, history };
}
function eIsPreseason(events, id) {
  const e = events.find(e => String(e.id) === id);
  return /preseason|pre-season/i.test(e?.seasonType?.name || '') || String(e?.seasonType?.type) === '1';
}
