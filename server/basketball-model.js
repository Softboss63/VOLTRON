// Transparent, uncalibrated baseline. Scores must include the same periods
// (including overtime, if applicable) throughout the supplied league history.
const DAY = 86400000;
const HALF_LIFE = 90 * DAY;
const PRIOR_GAMES = 8;
const completed = new Set(['completed', 'finished', 'final', 'ft']);
const identity = value => value == null ? '' : String(value).trim();
const basketball = value => String(value).toLowerCase() === 'basketball';
const average = (rows, value) => rows.reduce((s, r) => s + r.weight * value(r), 0)
  / rows.reduce((s, r) => s + r.weight, 0);

function variance(rows, value) {
  const mean = average(rows, value);
  const w = rows.reduce((s, r) => s + r.weight, 0);
  const w2 = rows.reduce((s, r) => s + r.weight ** 2, 0);
  return rows.reduce((s, r) => s + r.weight * (value(r) - mean) ** 2, 0) / (w - w2 / w);
}

// Standard normal CDF approximation (absolute error approximately 7.5e-8).
function normalCDF(z) {
  const t = 1 / (1 + 0.2316419 * Math.abs(z));
  const tail = Math.exp(-z * z / 2) / Math.sqrt(2 * Math.PI) * t
    * (0.319381530 + t * (-0.356563782 + t * (1.781477937
      + t * (-1.821255978 + t * 1.330274429))));
  return z < 0 ? tail : 1 - tail;
}

export function basketballPrediction(fixture, games, options = {}) {
  const warnings = [
    'Unvalidated statistical estimates, not guarantees; probabilities have not been calibrated.',
    'Lineups, injuries, player minutes, rest, travel and pace are unavailable and are not modeled.',
    'Lines are model-derived, not bookmaker offers. Scores must use consistent overtime rules.'
  ];
  const result = {
    markets: [], sample: [0, 0], expectedTotal: null,
    method: '90-day exponential recency weighting; venue scoring/conceding splits shrunk with 8 league-prior games; normal total/margin approximation with empirical league variances and standard-deviation floors of 12/10 points.',
    source: 'Voltron basketball v2', factors: [], warnings, validation: 'unvalidated'
  };
  const kickoff = Date.parse(fixture?.kickoff);
  const asOf = options.asOf === undefined ? Date.now() : Date.parse(options.asOf);
  const homeId = identity(fixture?.homeId), awayId = identity(fixture?.awayId);
  const leagueId = identity(fixture?.leagueId);
  if (!basketball(fixture?.sport) || !homeId || !awayId || homeId === awayId
      || !leagueId || !Number.isFinite(kickoff) || !Number.isFinite(asOf)) {
    warnings.push('Abstained: invalid fixture identity, sport, league or cutoff timestamp.');
    return result;
  }
  const cutoff = Math.min(asOf, kickoff);
  const seen = new Set();
  const history = (Array.isArray(games) ? games : []).filter(g => {
    if (!g || !basketball(g.sport) || identity(g.leagueId) !== leagueId
        || !completed.has(String(g.status).toLowerCase())
        || !identity(g.homeId) || !identity(g.awayId) || identity(g.homeId) === identity(g.awayId)
        || !Number.isInteger(g.homeScore) || !Number.isInteger(g.awayScore)
        || g.homeScore < 0 || g.awayScore < 0
        || !(Date.parse(g.kickoff) < cutoff)
        || (identity(fixture.id) && identity(g.id) === identity(fixture.id))) return false;
    // Also catch provider duplicates with distinct IDs but identical participants/time.
    const event = `${identity(g.homeId)}:${identity(g.awayId)}:${Date.parse(g.kickoff)}`;
    const id = identity(g.id) ? `id:${identity(g.id)}` : event;
    if (seen.has(id) || seen.has(event)) return false;
    seen.add(id); seen.add(event);
    return true;
  }).sort((a, b) => Date.parse(b.kickoff) - Date.parse(a.kickoff));
  // Relative-to-newest weights avoid underflow for old historical snapshots.
  const newest = history.length ? Date.parse(history[0].kickoff) : cutoff;
  const rows = history.map(g => ({ ...g,
    weight: Math.max(1e-12, 2 ** (-(newest - Date.parse(g.kickoff)) / HALF_LIFE))
  }));
  const teamRows = id => rows.filter(g => identity(g.homeId) === id || identity(g.awayId) === id);
  result.sample = [teamRows(homeId).length, teamRows(awayId).length];
  result.factors.push({ cutoff: new Date(cutoff).toISOString(), leagueGames: rows.length,
    homeGames: result.sample[0], awayGames: result.sample[1], halfLifeDays: 90, priorGames: PRIOR_GAMES });
  const lowHistory = rows.length < 20 || result.sample.some(n => n < 6);
  if (lowHistory && !options.allowLowHistory) {
    warnings.push('Abstained: at least 6 completed same-league games per team and 20 league games are required.');
    return result;
  }
  const priors = { nba: [114, 111], wnba: [82, 80], 'mens-college-basketball': [75, 72], 'womens-college-basketball': [70, 67] };
  const prior = priors[fixture.leagueSlug];
  if (lowHistory && !prior) {
    warnings.push('Abstained: no low-history baseline configured for this basketball league.');
    return result;
  }
  const baseline = (field, value) => (rows.reduce((s, g) => s + g.weight * g[field], 0) + 10 * value) / (rows.reduce((s, g) => s + g.weight, 0) + 10);
  const leagueHome = lowHistory ? baseline('homeScore', prior[0]) : average(rows, g => g.homeScore);
  const leagueAway = lowHistory ? baseline('awayScore', prior[1]) : average(rows, g => g.awayScore);
  if (lowHistory) {
    result.lowHistory = true;
    result.method = 'Low-history baseline: league rate = (weighted scores + 10 × prior) / (weight + 10); team venue rates use 8 league-prior games. Average own scoring and opponent conceded rates; normal total/margin markets.';
    warnings.push('Low history: low-confidence, unvalidated baseline. Assumed home/away scoring priors: ' + prior.join('/') + '. No history means a prior-only prediction.');
  }
  const h = rows.filter(g => identity(g.homeId) === homeId);
  const a = rows.filter(g => identity(g.awayId) === awayId);
  const shrink = (split, field, baseline) => {
    const weight = split.reduce((s, g) => s + g.weight, 0);
    return (split.reduce((s, g) => s + g.weight * g[field], 0) + PRIOR_GAMES * baseline)
      / (weight + PRIOR_GAMES);
  };
  const homeMean = (shrink(h, 'homeScore', leagueHome) + shrink(a, 'homeScore', leagueHome)) / 2;
  const awayMean = (shrink(a, 'awayScore', leagueAway) + shrink(h, 'awayScore', leagueAway)) / 2;
  const total = homeMean + awayMean, margin = homeMean - awayMean;
  const totalVariance = Math.max(144, rows.length > 1 ? variance(rows, g => g.homeScore + g.awayScore) : 144);
  const marginVariance = Math.max(100, rows.length > 1 ? variance(rows, g => g.homeScore - g.awayScore) : 100);
  const totalLine = Math.floor(total) + 0.5;
  const homeLine = -(Math.floor(margin) + 0.5); // Half-points: never zero or a push.
  const add = (key, label, p, category, line) => result.markets.push({
    id: `${fixture.id}:${key}`, key, label: `${label} (estimate)`,
    probability: p * 100, fairOdds: 1 / p, category, line
  });
  const over = 1 - normalCDF((totalLine - total) / Math.sqrt(totalVariance));
  add('total_over', `Over ${totalLine} points`, over, 'totals', totalLine);
  add('total_under', `Under ${totalLine} points`, 1 - over, 'totals', totalLine);
  const homeCover = 1 - normalCDF((-homeLine - margin) / Math.sqrt(marginVariance));
  const signed = n => n > 0 ? `+${n}` : String(n);
  add('spread_home', `${fixture.home || 'Home'} ${signed(homeLine)} points`, homeCover, 'spread', homeLine);
  add('spread_away', `${fixture.away || 'Away'} ${signed(-homeLine)} points`, 1 - homeCover, 'spread', -homeLine);
  result.expectedTotal = total;
  result.expectedScores = { home: homeMean, away: awayMean };
  result.factors.push({ homeVenueGames: h.length, awayVenueGames: a.length,
    leagueHomeMean: leagueHome, leagueAwayMean: leagueAway, expectedMargin: margin,
    totalVariance, marginVariance });
  if (h.length < 6 || a.length < 6) warnings.push('Sparse venue splits: estimates rely more heavily on league priors.');
  return result;
}
