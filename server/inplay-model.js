const clamp = (n, low, high) => Math.max(low, Math.min(high, n));
const finite = n => typeof n === 'number' && Number.isFinite(n);
const normalize = a => { const sum = a.reduce((s, v) => s + v, 0); return a.map(v => v / sum); };
const sides = ['home', 'away'];
function poisson(mean) {
  const p = [Math.exp(-mean)];
  for (let k = 1; k < 60; k++) p.push(p[k - 1] * mean / k);
  return normalize(p);
}
function points(mean) {
  if (mean <= 0) return [1];
  const variance = Math.max(1, 2.5 * mean);
  return normalize(Array.from({ length: Math.ceil(mean + 9 * Math.sqrt(variance)) + 1 }, (_, k) => Math.exp(-((k - mean) ** 2) / (2 * variance))));
}
export function soccerClock(f) {
  if (!f.regulationComplete || f.period > 2 || /extra|penalt|shootout/i.test(f.status)) return null;
  if (/^HT$|half.?time/i.test(f.status)) return { elapsed: 45, remaining: 50, assumption: '45 minutes plus an assumed five minutes of second-half stoppage time remain.' };
  const match = /^(\d+)(?:\s*['′]?\s*\+\s*(\d+))?\s*['′]?$/.exec(f.clock || '');
  if (!match || ![1, 2].includes(f.period)) return null;
  const minute = Number(match[1]), added = Number(match[2] || 0);
  if (minute > 90 || (f.period === 1 && minute > 45) || (f.period === 2 && minute < 45)) return null;
  // First-half added time does not shorten the second half.
  const elapsed = f.period === 1 ? Math.min(minute, 45) : minute + added;
  const remaining = f.period === 1 ? 90 - elapsed + 5 : Math.max(1, 95 - elapsed);
  return { elapsed, remaining, assumption: elapsed >= 90 ? 'Stoppage-time end is unknown; at least one further minute is assumed until the final whistle.' : 'Second-half stoppage time is assumed to be five minutes; actual added time can differ.' };
}
export function basketballClock(f, format) {
  if (![2, 4].includes(format?.periods) || ![600, 720, 1200].includes(format?.clock)) return null;
  if (!Number.isInteger(f.period) || f.period < 1 || f.period > format.periods) return null;
  const match = /^(?:(\d+):)?(\d+(?:\.\d+)?)$/.exec(f.clock || '');
  if (!match) return null;
  const seconds = Number(match[1] || 0) * 60 + Number(match[2]);
  if (seconds > format.clock || (match[1] && Number(match[2]) >= 60)) return null;
  const elapsed = ((f.period - 1) * format.clock + format.clock - seconds) / 60;
  const duration = format.periods * format.clock / 60;
  return { elapsed, remaining: duration - elapsed, duration, assumption: 'Regulation only; overtime and late intentional-foul strategy are not modeled.' };
}

function soccerEvidence(snapshot, side) {
  const f = snapshot.fixture;
  const teamId = f[`${side}Id`];
  const stats = snapshot.stats[side];
  const events = (snapshot.events || []).filter(event => event.teamId && event.teamId === teamId);
  const players = new Map((snapshot.players || []).filter(player => player.teamId === teamId).map(player => [player.id, player]));
  const identity = event => event.playerId || event.player || event.id;
  const dismissals = events.filter(event => ['red-card', 'yellow-red-card'].includes(event.kind));
  const nonPlaying = event => event.offField || players.get(event.playerId)?.played === false;
  const offField = new Set(dismissals.filter(nonPlaying).map(identity));
  const sentOff = new Set(dismissals.filter(event => !nonPlaying(event)).map(identity));
  const reds = clamp(Math.max(sentOff.size, (stats.redCards ?? 0) - offField.size), 0, 4);

  const departed = new Map();
  for (const player of players.values()) {
    if (player.subbedOut && player.played) departed.set(player.id, { name: player.name });
  }
  for (const event of events) {
    if (event.kind === 'substitution' && event.replaced) {
      const id = event.replacedId || event.replaced;
      departed.set(id, { name: event.replaced, injured: event.injuryRelated || departed.get(id)?.injured });
    }
  }
  const yellowEvents = events.filter(event => event.kind === 'yellow-card');
  const inactive = event => nonPlaying(event) || departed.has(identity(event)) || sentOff.has(identity(event));
  const cautions = new Set(yellowEvents.filter(event => !inactive(event)).map(identity));
  const inactiveCautions = yellowEvents.filter(inactive).length;
  const yellows = clamp(Math.max(cautions.size, (stats.yellowCards ?? 0) - inactiveCautions), 0, 4);

  const goals = events.filter(event => event.kind === 'goal' && !event.ownGoal);
  let lostContribution = 0, injuryExits = 0;
  const departures = [];
  for (const [id, player] of departed) {
    if (sentOff.has(id)) continue;
    const goalsScored = goals.filter(goal => identity(goal) === id).length;
    const contribution = Math.max(goalsScored, players.get(id)?.shotsOnTarget || 0);
    lostContribution += contribution;
    if (player.injured) injuryExits++;
    if (contribution || player.injured) departures.push(`${player.name}${goalsScored ? ' (scorer)' : ''}${player.injured ? ' — injury substitution' : ''}`);
  }
  const teamAttempts = Math.max(stats.shotsOnTarget ?? 0,
    [...players.values()].reduce((total, player) => total + (player.shotsOnTarget || 0), 0), f[`${side}Score`]);
  const departurePenalty = 1 - Math.min(.12, .2 * lostContribution / (teamAttempts + 2) + .02 * Math.min(injuryExits, 2));
  return { stats, reds, yellows, departurePenalty, departures, scorers: events.filter(event => event.kind === 'goal') };
}

function soccerRates(snapshot, prior, scores, clock, result) {
  const f = snapshot.fixture;
  const evidence = sides.map(side => soccerEvidence(snapshot, side));
  return evidence.map(({ stats, reds, departurePenalty, departures, scorers }, index) => {
    const name = f[sides[index]];
    const opponent = evidence[1 - index];
    const rate = (2 * prior[index] + scores[index]) / (180 + clock.elapsed);
    const intensity = (value, baseline, low, high) => finite(value) && clock.elapsed >= 5
      ? clamp((value + baseline / 2) * 90 / ((clock.elapsed + 45) * baseline), low, high) : 1;
    const onTarget = intensity(stats.shotsOnTarget, 4.5, .7, 1.35);
    const shots = intensity(stats.shots, 12, .85, 1.15);
    const corners = intensity(stats.corners, 5, .9, 1.1);
    const possession = finite(stats.possession) ? clamp(stats.possession / 50, .9, 1.1) : 1;
    const pressure = .65 * onTarget + .15 * shots + .1 * corners + .1 * possession;
    const dismissal = .7 ** reds * 1.15 ** opponent.reds;
    const caution = 1.015 ** opponent.yellows;
    const deficit = clamp(scores[1 - index] - scores[index], 0, 2);
    const scoreState = 1 + deficit * .1;
    const percent = factor => `${Math.round(factor * 100)}% of rate`;
    const scoringEvents = scorers.filter(goal => goal.player).map(goal => `${goal.player} ${goal.minute}${goal.ownGoal ? ' (own goal)' : ''}`.trim());
    if (scoringEvents.length) result.factors.push(`${name} goal log · ${scoringEvents.join(', ')}`);
    result.factors.push(`${name} · Attacking pressure ${percent(pressure)}. Red cards ${percent(dismissal)}. Opponent cautions ${percent(caution)}. Scoreline ${percent(scoreState)}.`);
    if (departures.length) result.factors.push(`${name} departures · ${departures.join(', ')}. Remaining scoring rate ${percent(departurePenalty)} after the departure adjustment.`);
    return clamp(rate * clock.remaining * pressure * dismissal * caution * scoreState * departurePenalty, 0, 15);
  });
}

export function predictInPlay(snapshot, prematch = null, now = Date.now()) {
  const f = snapshot.fixture;
  const result = { kind: 'in-play', state: 'unavailable', markets: [], scenarios: [], generatedAt: new Date(now).toISOString(),
    source: 'Voltron experimental in-play v2', warnings: [...snapshot.warnings], factors: [], validation: 'uncalibrated', snapshotAt: snapshot.fetchedAt };
  const abstain = reason => ({ ...result, reason });
  if (f.state !== 'in') return abstain(f.state === 'post' ? 'Match finished. Live forecasts have stopped.' : 'This match is not currently in play.');
  if (!Number.isFinite(Date.parse(snapshot.fetchedAt)) || now - Date.parse(snapshot.fetchedAt) > 90000 || Date.parse(snapshot.fetchedAt) > now + 5000) return abstain('The live snapshot is stale or has an invalid timestamp.');
  if (![f.homeScore, f.awayScore].every(n => Number.isSafeInteger(n) && n >= 0)) return abstain('A valid current score is required.');
  const clock = f.sport === 'soccer' ? soccerClock(f) : basketballClock(f, snapshot.format);
  if (!clock || clock.remaining <= 0) return abstain('The regulation match clock is unavailable, or the game is in extra time/overtime.');
  result.clock = clock;
  result.factors.push(`Current score: ${f.homeScore}–${f.awayScore}; approximately ${clock.remaining.toFixed(1)} regulation minutes remain.`, clock.assumption);
  result.warnings.push('Experimental estimates. The adjustments have yet to be calibrated on live match data.');
  // Only a snapshot genuinely created before kickoff can supply a pre-match prior.
  const priorUsable = prematch?.state === 'ready' && Date.parse(prematch.generatedAt) < Date.parse(f.kickoff);
  const structured = priorUsable && prematch.expectedScores;
  let prior;
  result.baseline = 'General scoring rates';
  const history = snapshot.history;
  if (history && [history.expectedScores.home, history.expectedScores.away].every(v => finite(v) && v > 0)) {
    prior = [history.expectedScores.home, history.expectedScores.away];
    result.baseline = 'ESPN history: ' + f.home + ' (' + history.sample[0] + ' games), ' + f.away + ' (' + history.sample[1] + ' games)';
    result.factors.push(result.baseline + '. Only completed games before kickoff are used.');
  } else if (structured && [structured.home, structured.away].every(v => finite(v) && v > 0)
      && !(f.sport === 'basketball' && !f.leagueSlug && prematch.sample?.every(n => n === 0))) {
    prior = [structured.home, structured.away];
    result.baseline = prematch.sample?.some(n => n > 0) ? 'Saved team history' : 'Pre-match scoring rates without team history';
    result.factors.push('Baseline: ' + result.baseline + '.');
  } else if (priorUsable && !structured && finite(prematch.expectedTotal) && prematch.expectedTotal > 0) {
    prior = [prematch.expectedTotal / 2, prematch.expectedTotal / 2];
    result.factors.push('Baseline: saved pre-match expected total, split equally because the older snapshot has no structured team scoring rates.');
  } else {
    prior = f.sport === 'soccer' ? [1.35, 1.15] : f.leagueSlug === 'nba' ? [112, 112] : [78, 78];
    result.warnings.push('No usable pre-match baseline: generic scoring assumptions are used, not measured team strength.');
  }
  const scores = [f.homeScore, f.awayScore];
  let means;
  if (f.sport === 'soccer') {
    means = soccerRates(snapshot, prior, scores, clock, result);
    result.method = 'The model adds Poisson-distributed remaining goals to the current score. It starts with a pre-match scoring rate, then adjusts for the time left, scoreline, shots, possession, corners, cards, and verified player departures.';
    result.warnings.push('Shots on target receive the most weight among attacking statistics. Missing statistics leave the corresponding adjustment neutral.',
      'Scorers affect the scoreline. A scorer or player with shots on target who leaves the match can lower the team’s remaining scoring estimate. Injury commentary affects the estimate only when it confirms why a player was substituted.',
      'Card estimates use team totals when the player log is incomplete. A team total may include bench or staff cards.');
  } else {
    const possessions = sides.map(side => {
      const s = snapshot.stats[side];
      return [s.shots, s.freeThrowAttempts, s.offensiveRebounds, s.turnovers].every(finite)
        ? s.shots + .44 * s.freeThrowAttempts - s.offensiveRebounds + s.turnovers : null;
    });
    const observed = possessions.every(p => finite(p) && p > 0) ? (possessions[0] + possessions[1]) / 2 : null;
    const priorPossessions = f.leagueSlug === 'nba' ? 100 : 73;
    means = sides.map((side, i) => {
      if (observed && clock.elapsed >= 4) {
        const pace = (priorPossessions * 20 / clock.duration + observed) / (20 + clock.elapsed);
        const efficiency = (prior[i] / priorPossessions * 30 + scores[i]) / (30 + observed);
        return clamp(pace * efficiency * clock.remaining, 0, 250);
      }
      return clamp((prior[i] * 20 / clock.duration + scores[i]) / (20 + clock.elapsed) * clock.remaining, 0, 250);
    });
    result.method = 'Remaining points use a discrete, nonnegative normal approximation with variance 2.5 times expected remaining points. Scoring pace is shrunk toward a pre-match baseline; possessions use FGA + 0.44×FTA − offensive rebounds + turnovers when available.';
    result.factors.push(observed ? `Estimated possessions so far: ${observed.toFixed(1)} per team; free throws, offensive rebounds and turnovers inform remaining pace.` : 'Possession inputs unavailable: projection uses the observed scoring pace.');
    result.warnings.push('Fouls, injuries and player scoring leaders are contextual; rotations, foul-outs and intentional fouling are not quantified.');
  }
  result.expectedRemaining = { home: means[0], away: means[1] };
  result.expectedFinal = { home: scores[0] + means[0], away: scores[1] + means[1] };
  const hp = (f.sport === 'soccer' ? poisson : points)(means[0]), ap = (f.sport === 'soccer' ? poisson : points)(means[1]);
  const cells = [], totals = new Map();
  let draw = 0, homeWin = 0, awayWin = 0, both = 0;
  hp.forEach((p, i) => ap.forEach((q, j) => {
    const h = scores[0] + i, a = scores[1] + j, mass = p * q;
    if (h === a) draw += mass;
    else if (h > a) homeWin += mass;
    else awayWin += mass;
    if (h > 0 && a > 0) both += mass;
    totals.set(h + a, (totals.get(h + a) || 0) + mass);
    if (f.sport === 'soccer') cells.push({ home: h, away: a, probability: mass * 100 });
  }));
  result.outcomes = { home: clamp(homeWin * 100, 0, 100), draw: clamp(draw * 100, 0, 100), away: clamp(awayWin * 100, 0, 100) };
  result.scenarios = cells.sort((a, b) => b.probability - a.probability).slice(0, 3);
  const add = (key, label, probability, category, settled = false) => result.markets.push({
    id: `${f.id}:live:${key}`, label, probability: clamp(probability * 100, 0, 100), category, settled,
  });
  if (f.sport === 'soccer') {
    add('draw', 'Full-time draw', draw, 'draw');
    add('1x', `${f.home} or draw`, homeWin + draw, 'double_chance');
    add('x2', `${f.away} or draw`, awayWin + draw, 'double_chance');
    add('btts', 'Both teams to score', both, 'goals', scores.every(n => n > 0));
    add('next_goal', 'At least one more goal', 1 - hp[0] * ap[0], 'goals');
  }
  const total = scores[0] + scores[1];
  const lines = f.sport === 'soccer' ? [...new Set([2.5, 3.5, total + .5])].filter(line => line > total)
    : [Math.max(total + .5, Math.floor(result.expectedFinal.home + result.expectedFinal.away) + .5)];
  for (const line of lines) {
    const over = [...totals].reduce((sum, [n, p]) => sum + (n > line ? p : 0), 0);
    add(`over${line}`, `Over ${line} ${f.sport === 'soccer' ? 'goals' : 'regulation points'}`, over, 'totals');
    add(`under${line}`, `Under ${line} ${f.sport === 'soccer' ? 'goals' : 'regulation points'}`, 1 - over, 'totals');
  }
  let cumulative = 0, lower, upper;
  for (const [n, p] of [...totals].sort((a, b) => a[0] - b[0])) { cumulative += p; if (lower == null && cumulative >= .1) lower = n; if (upper == null && cumulative >= .9) upper = n; }
  result.totalRange = { lower, upper, mass: .8 };
  result.state = 'ready';
  return result;
}
