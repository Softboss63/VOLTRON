import { teamName } from './sportybet.js';
import { dayOf } from './live-feed.js';
import { normalizeLiveSummary } from './live-snapshot.js';
import { soccerClock, basketballClock } from './inplay-model.js';
import { analyze } from './daily-predictions.js';

export function matchTeams(f, rows) {
  const home = teamName(f.home), away = teamName(f.away);
  if (!home || !away || home === away) return null;
  const matches = rows.filter(g => g.state === 'in' && g.sport === f.sport
    && Math.abs(Date.parse(f.kickoff) - Date.parse(g.kickoff)) <= 900000
    && teamName(g.home) === home && teamName(g.away) === away);
  return matches.length === 1 ? matches[0] : null;
}

export function combineStats(base, details) {
  const f = base.fixture, g = details.fixture;
  const elapsed = game => (game.sport === 'soccer' ? soccerClock(game) : basketballClock(game, base.format))?.elapsed;
  if (g.state !== 'in' || f.homeScore !== g.homeScore || f.awayScore !== g.awayScore
      || f.period !== g.period || !(Math.abs(elapsed(f) - elapsed(g)) <= 2)
      || Math.abs(Date.parse(base.fetchedAt) - Date.parse(details.fetchedAt)) > 45000) return base;
  // Keep SportyBet fixture and selection IDs; translate ESPN player/event team IDs.
  const translate = rows => rows.map(row => ({ ...row, teamId: row.teamId === g.homeId
    ? f.homeId : row.teamId === g.awayId ? f.awayId : '' }));
  return { ...base, stats: details.stats, events: translate(details.events), players: translate(details.players),
    leaders: translate(details.leaders), injuries: details.injuries, injuryCoverage: details.injuryCoverage,
    warnings: [...base.warnings.slice(1), ...details.warnings], source: 'SportyBet score and clock · ESPN match details' };
}

export function createLiveEvidence({ feed, fetcher = fetch }) {
  const cache = new Map();
  function cached(key, ttl, load) {
    const hit = cache.get(key);
    if (hit && hit.until > Date.now()) return hit.work;
    const work = load().catch(() => null);
    cache.set(key, { work, until: Date.now() + ttl });
    if (cache.size > 250) cache.delete(cache.keys().next().value);
    return work;
  }
  return async base => {
    const date = dayOf(base.fixture.kickoff);
    let boardTimer;
    const board = await Promise.race([cached(date, 60000, () => feed.daily(date)),
      new Promise(resolve => { boardTimer = setTimeout(() => resolve(null), 1200); })]);
    clearTimeout(boardTimer);
    const g = matchTeams(base.fixture, board?.fixtures || []);
    if (!g) return base;
    const summary = cached('stats:' + g.id, 22000, async () => {
      const path = g.sport + '/' + (g.leagueSlug || 'all') + '/summary?event=' + encodeURIComponent(g.providerId);
      const response = await fetcher('https://site.api.espn.com/apis/site/v2/sports/' + path, { signal: AbortSignal.timeout(5000) });
      return response.ok ? normalizeLiveSummary(await response.json(), g) : null;
    });
    const form = cached('form:' + g.id, 1800000, async () => {
      if (!g.leagueSlug || !g.season || g.neutralSite) return null;
      const fixture = { ...g, kickoff: new Date(Math.min(Date.parse(g.kickoff), Date.parse(base.fixture.kickoff))).toISOString() };
      const prediction = analyze(fixture, await feed.history(fixture));
      return prediction.expectedScores && prediction.sample.every(n => n > 0)
        ? { expectedScores: prediction.expectedScores, sample: prediction.sample } : null;
    });
    // Allow slow searches to populate the cache for the next poll, never block a forecast on them.
    let timer;
    const deadline = new Promise(resolve => { timer = setTimeout(() => resolve(null), 900); });
    const [details, history] = await Promise.all([Promise.race([summary, deadline]), Promise.race([form, deadline])]);
    clearTimeout(timer);
    return { ...(details ? combineStats(base, details) : base), history };
  };
}
