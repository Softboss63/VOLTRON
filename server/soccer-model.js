const DAY = 86400000;
const SOURCE = 'Voltron soccer Poisson v1';
const identity = v => v == null ? '' : String(v).trim();
const timestamp = v => typeof v === 'number' ? v : Date.parse(v);
const completed = new Set(['completed', 'finished', 'final', 'ft']);
const soccer = v => identity(v).toLowerCase() === 'soccer';

// Penalized Poisson log likelihood, coordinate Newton updates with exact
// one-dimensional line search. Positive defence parameters mean more conceded.
function fit(rows, teams) {
  const index = new Map(teams.map((t, i) => [t, i]));
  const n = teams.length, size = 2 + 6 * n;
  const observations = rows.flatMap(g => {
    const h = index.get(g.homeId), a = index.get(g.awayId);
    return [
      { y: g.homeScore, w: g.weight, x: [0, 1, 2 + h, 2 + n + a, 2 + 2 * n + h, 2 + 5 * n + a] },
      { y: g.awayScore, w: g.weight, x: [0, 2 + a, 2 + n + h, 2 + 3 * n + a, 2 + 4 * n + h] }
    ];
  });
  const beta = Array(size).fill(0);
  beta[0] = Math.log(Math.max(0.05, observations.reduce((s, o) => s + o.w * o.y, 0)
    / observations.reduce((s, o) => s + o.w, 0)));
  const eta = observations.map(() => beta[0]);
  const members = Array.from({ length: size }, () => []);
  observations.forEach((o, i) => o.x.forEach(j => members[j].push(i)));
  // Weak intercept/home priors, stronger zero-centred team effects; all learned
  // from the same league sample, including opponents outside the target pair.
  const penalty = beta.map((_, j) => j === 0 ? 0.1 : j === 1 ? 2 : j < 2 + 2 * n ? 6 : 12);
  for (let iteration = 0; iteration < 500; iteration++) {
    let largest = 0;
    for (let j = 0; j < size; j++) {
      let gradient = -penalty[j] * beta[j], curvature = penalty[j];
      for (const i of members[j]) {
        const o = observations[i], mu = Math.exp(eta[i]);
        gradient += o.w * (o.y - mu);
        curvature += o.w * mu;
      }
      let step = Math.max(-1, Math.min(1, gradient / curvature));
      for (let attempt = 0; attempt < 30; attempt++) {
        let gain = -penalty[j] * (beta[j] * step + step * step / 2);
        for (const i of members[j]) {
          const o = observations[i];
          gain += o.w * (o.y * step - Math.exp(eta[i]) * Math.expm1(step));
        }
        if (gain >= -1e-12) break;
        step /= 2;
      }
      beta[j] += step;
      members[j].forEach(i => { eta[i] += step; });
      largest = Math.max(largest, Math.abs(step));
    }
    if (largest < 1e-8) return { beta, index, n, converged: true };
  }
  return { beta, index, n, converged: false };
}

function poisson(mean) {
  const values = [Math.exp(-mean)];
  let sum = values[0];
  for (let k = 1; k < 200; k++) {
    values.push(values[k - 1] * mean / k);
    sum += values[k];
    if (k > mean && 1 - sum < 1e-14) break;
  }
  return values.map(p => p / sum);
}

export function soccerPrediction(fixture, games, options = {}) {
  const now = Date.now();
  const result = {
    markets: [], sample: [0, 0], expectedTotal: null, factors: [],
    warnings: ['Unvalidated, uncalibrated estimates; independent Poisson scores may misestimate draws and correlated scoring.',
      'Lineups, injuries and player strengths are unavailable and are not modeled.'],
    validation: 'unvalidated', source: SOURCE, generatedAt: new Date(now).toISOString(),
    method: 'Opponent-adjusted Poisson attack/defence with separate team home/away effects and learned league home advantage. 90-day recency half-life; ridge penalties: team 6, venue 12, home advantage 2, intercept 0.1. Normalized score grid.'
  };
  const abstain = reason => { result.warnings.push(`Abstained: ${reason}`); return result; };
  const homeId = identity(fixture?.homeId), awayId = identity(fixture?.awayId);
  const leagueId = identity(fixture?.leagueId), kickoff = timestamp(fixture?.kickoff);
  const asOf = options.asOf == null ? now : timestamp(options.asOf);
  if (!soccer(fixture?.sport) || !homeId || !awayId || homeId === awayId || !leagueId
      || !Number.isFinite(kickoff) || !Number.isFinite(asOf)) return abstain('invalid fixture or cutoff.');
  const cutoff = Math.min(asOf, kickoff);
  const seenIds = new Set(), seenEvents = new Set();
  const rows = (Array.isArray(games) ? games : []).filter(g => g && soccer(g.sport)
    && identity(g.leagueId) === leagueId && completed.has(identity(g.status).toLowerCase())
    && identity(g.homeId) && identity(g.awayId) && identity(g.homeId) !== identity(g.awayId)
    && Number.isSafeInteger(g.homeScore) && g.homeScore >= 0
    && Number.isSafeInteger(g.awayScore) && g.awayScore >= 0
    && timestamp(g.kickoff) < cutoff
    && !(identity(fixture.id) && identity(g.id) === identity(fixture.id)))
    .map(g => ({ id: identity(g.id), homeId: identity(g.homeId), awayId: identity(g.awayId),
      homeScore: g.homeScore, awayScore: g.awayScore, time: timestamp(g.kickoff) }))
    // Stable ordering makes duplicate selection independent of caller ordering.
    .sort((a, b) => b.time - a.time || JSON.stringify(a).localeCompare(JSON.stringify(b)))
    .filter(g => {
      const event = JSON.stringify([g.homeId, g.awayId, g.time]);
      const duplicate = (g.id && seenIds.has(g.id)) || seenEvents.has(event);
      if (g.id) seenIds.add(g.id);
      seenEvents.add(event);
      return !duplicate;
    });
  rows.forEach(g => { g.weight = 2 ** (-(cutoff - g.time) / (90 * DAY)); });
  result.sample = [homeId, awayId].map(id => rows.filter(g => g.homeId === id || g.awayId === id).length);
  const h2h = rows.filter(g => (g.homeId === homeId && g.awayId === awayId)
    || (g.homeId === awayId && g.awayId === homeId)).length;
  result.factors.push(`Strict history cutoff: ${new Date(cutoff).toISOString()}.`,
    `Same-league completed games: ${rows.length}; home team: ${result.sample[0]}; away team: ${result.sample[1]}.`,
    `H2H diagnostic: ${h2h} games; included once in league fitting with no extra H2H adjustment.`);
  const lowHistory = rows.length < 30 || result.sample.some(n => n < 6);
  if (lowHistory && !options.allowLowHistory) {
    return abstain('at least 6 completed games per team and 30 league games are required.');
  }
  let homeMean, awayMean;
  if (lowHistory) {
    const weight = rows.reduce((s, g) => s + g.weight, 0);
    const baseline = (field, prior) => (rows.reduce((s, g) => s + g.weight * g[field], 0) + 10 * prior) / (weight + 10);
    const rate = (id, venue, field, prior) => {
      const split = rows.filter(g => g[venue] === id);
      return (split.reduce((s, g) => s + g.weight * g[field], 0) + 8 * prior) / (split.reduce((s, g) => s + g.weight, 0) + 8);
    };
    const h = baseline('homeScore', 1.4), a = baseline('awayScore', 1.1);
    homeMean = (rate(homeId, 'homeId', 'homeScore', h) + rate(awayId, 'awayId', 'homeScore', h)) / 2;
    awayMean = (rate(awayId, 'awayId', 'awayScore', a) + rate(homeId, 'homeId', 'awayScore', a)) / 2;
    result.lowHistory = true;
    result.method = 'Low-history baseline: league rate = (weighted scores + 10 × prior) / (weight + 10); team venue rate = (weighted scores + 8 × league rate) / (weight + 8). Average own attack and opponent conceded rates, then use independent Poisson scores.';
    result.warnings.push('Low history: low-confidence, unvalidated baseline. Assumed priors: 1.4 home / 1.1 away goals. No history means a prior-only prediction.');
  } else {
  const teams = [...new Set(rows.flatMap(g => [g.homeId, g.awayId]))].sort();
  const { beta, index, n, converged } = fit(rows, teams);
  if (!converged) return abstain('model fitting did not converge.');
  const h = index.get(homeId), a = index.get(awayId);
  homeMean = Math.exp(beta[0] + beta[1] + beta[2 + h] + beta[2 + n + a] + beta[2 + 2 * n + h] + beta[2 + 5 * n + a]);
  awayMean = Math.exp(beta[0] + beta[2 + a] + beta[2 + n + h] + beta[2 + 3 * n + a] + beta[2 + 4 * n + h]);
  if (![homeMean, awayMean].every(v => Number.isFinite(v) && v > 0 && v <= 30)) {
    return abstain('fitted scoring rates are outside the supported numerical range.');
  }
  result.expectedTotal = homeMean + awayMean;
  result.expectedScores = { home: homeMean, away: awayMean };
  result.factors.push(`Expected goals: home ${homeMean.toFixed(4)}, away ${awayMean.toFixed(4)}.`,
    `Learned home scoring multiplier: ${Math.exp(beta[1]).toFixed(4)}.`,
    'Opponent attack and defence effects are jointly estimated and shrunk toward the league baseline.');
  }
  result.expectedTotal = homeMean + awayMean;
  result.expectedScores = { home: homeMean, away: awayMean };
  const hp = poisson(homeMean), ap = poisson(awayMean);
  let draw = 0, home = 0, away = 0, yes = 0, no = 0;
  const lines = [1.5, 2.5, 3.5], over = [0, 0, 0], under = [0, 0, 0];
  hp.forEach((p, i) => ap.forEach((q, j) => {
    const mass = p * q;
    if (i === j) draw += mass;
    else if (i > j) home += mass;
    else away += mass;
    if (i > 0 && j > 0) yes += mass; else no += mass;
    lines.forEach((line, k) => { if (i + j > line) over[k] += mass; else under[k] += mass; });
  }));
  const add = (key, label, category, p, line) => result.markets.push({
    id: `${identity(fixture.id) || JSON.stringify([homeId, awayId, kickoff])}:${key}`,
    key, label, category, probability: p * 100, fairOdds: 1 / p, source: SOURCE,
    ...(line === undefined ? {} : { line })
  });
  add('draw', 'Full-time draw', 'draw', draw);
  add('double_chance_1x', 'Home or draw', 'double_chance', home + draw);
  add('double_chance_x2', 'Draw or away', 'double_chance', draw + away);
  add('double_chance_12', 'Home or away', 'double_chance', home + away);
  lines.forEach((line, k) => {
    add(`over${line * 10}`, `Over ${line} goals`, 'totals', over[k], line);
    add(`under${line * 10}`, `Under ${line} goals`, 'totals', under[k], line);
  });
  add('btts_yes', 'Both teams to score — Yes', 'btts', yes);
  add('btts_no', 'Both teams to score — No', 'btts', no);
  return result;
}
