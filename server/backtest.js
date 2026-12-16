#!/usr/bin/env node
// Usage: node server/backtest.js path/to/normalized-games.json
import { readFile } from 'node:fs/promises';

const EPSILON = 1e-15;
const MARKETS = ['draw', 'over25'];
const identity = value => (typeof value === 'string' || typeof value === 'number')
  && String(value).trim() !== '' && (typeof value !== 'number' || Number.isFinite(value));

function validate(input) {
  if (!Array.isArray(input)) throw new Error('Input must be a JSON array of normalized games.');
  const ids = new Set(), events = new Set();
  return input.map((game, index) => {
    const fail = message => { throw new Error(`Game ${index + 1}: ${message}`); };
    if (!game || typeof game !== 'object' || Array.isArray(game)) fail('expected an object.');
    for (const key of ['id', 'homeId', 'awayId', 'leagueId']) {
      if (!identity(game[key])) fail(`invalid ${key}.`);
    }
    if (String(game.homeId).trim() === String(game.awayId).trim()) fail('teams must differ.');
    if (game.sport !== 'soccer' || game.status !== 'FT') fail('expected sport soccer and status FT.');
    for (const key of ['homeScore', 'awayScore']) {
      if (!Number.isSafeInteger(game[key]) || game[key] < 0) fail(`invalid ${key}.`);
    }
    if (typeof game.kickoff !== 'string' || !Number.isFinite(Date.parse(game.kickoff))) {
      fail('kickoff must be a valid timestamp string.');
    }
    const id = String(game.id).trim();
    const event = JSON.stringify([String(game.leagueId).trim(), String(game.homeId).trim(),
      String(game.awayId).trim(), Date.parse(game.kickoff)]);
    if (ids.has(id) || events.has(event)) fail('duplicate game ID or fixture.');
    ids.add(id); events.add(event);
    // Only normalized fields enter the model; unknown fields might contain future information.
    return Object.freeze({ id, homeId: String(game.homeId).trim(), awayId: String(game.awayId).trim(),
      leagueId: String(game.leagueId).trim(), kickoff: game.kickoff,
      homeScore: game.homeScore, awayScore: game.awayScore, sport: 'soccer', status: 'FT' });
  }).sort((a, b) => Date.parse(a.kickoff) - Date.parse(b.kickoff));
}

function accumulator() {
  return { count: 0, brier: 0, logLoss: 0,
    bins: Array.from({ length: 10 }, () => ({ count: 0, probability: 0, outcomes: 0 })) };
}

function record(stats, probability, outcome) {
  stats.count++;
  stats.brier += (probability - outcome) ** 2;
  const clipped = Math.max(EPSILON, Math.min(1 - EPSILON, probability));
  stats.logLoss -= outcome * Math.log(clipped) + (1 - outcome) * Math.log(1 - clipped);
  const bin = stats.bins[Math.min(9, Math.floor(probability * 10))];
  bin.count++; bin.probability += probability; bin.outcomes += outcome;
}

function summarize(stats) {
  return {
    count: stats.count,
    brier: stats.count ? stats.brier / stats.count : null,
    logLoss: stats.count ? stats.logLoss / stats.count : null,
    reliabilityBins: stats.bins.map((bin, i) => ({
      lowerInclusive: i / 10, upper: (i + 1) / 10, upperInclusive: i === 9,
      count: bin.count,
      meanProbability: bin.count ? bin.probability / bin.count : null,
      observedFrequency: bin.count ? bin.outcomes / bin.count : null
    }))
  };
}

function probabilityFor(prediction, target) {
  if (prediction?.abstained === true || prediction?.abstain === true) return null;
  const markets = Array.isArray(prediction?.markets) ? prediction.markets : [];
  const matches = markets.filter(market => {
    if (!market || typeof market !== 'object') return false;
    const key = String(market.key || '').toLowerCase().replace(/[^a-z0-9]/g, '');
    const label = String(market.label || '').toLowerCase();
    return target === 'draw'
      ? ['draw', 'ftdraw', 'fulltimedraw'].includes(key) || /^full[- ]time draw\b/.test(label)
      : ['over25', 'totalover25', 'over25goals'].includes(key) || /^over\s+2\.5\s+goals\b/.test(label);
  });
  if (matches.length > 1) throw new Error(`Ambiguous ${target} markets returned by model.`);
  const market = matches[0];
  if (!market || market.abstained === true || market.abstain === true) return null;
  // Model API uses percentages, including values below 1%; never guess the scale.
  const p = market.probability;
  return typeof p === 'number' && Number.isFinite(p) && p >= 0 && p <= 100 ? p / 100 : null;
}

async function evaluate(games, soccerPrediction) {
  const history = [], leagues = new Map();
  const stats = Object.fromEntries(MARKETS.map(key => [key, {
    model: accumulator(), baseline: accumulator(), pairedModel: accumulator(),
    pairedBaseline: accumulator(), abstentions: 0
  }]));
  let fixturesWithAnyPrediction = 0;
  for (let start = 0; start < games.length;) {
    let end = start + 1;
    while (end < games.length && Date.parse(games[end].kickoff) === Date.parse(games[start].kickoff)) end++;
    for (const game of games.slice(start, end)) {
      const { homeScore, awayScore, status, ...fixture } = game;
      // No target scores/status are passed. The batch is added only after every prediction.
      const prediction = await soccerPrediction(Object.freeze(fixture), history.slice(), { asOf: fixture.kickoff });
      const league = leagues.get(game.leagueId);
      const outcomes = { draw: Number(homeScore === awayScore), over25: Number(homeScore + awayScore > 2.5) };
      let predicted = false;
      for (const key of MARKETS) {
        const item = stats[key], p = probabilityFor(prediction, key);
        const baseline = league?.count ? league[key] / league.count : null;
        if (baseline !== null) record(item.baseline, baseline, outcomes[key]);
        if (p === null) { item.abstentions++; continue; }
        predicted = true;
        record(item.model, p, outcomes[key]);
        if (baseline !== null) {
          record(item.pairedModel, p, outcomes[key]);
          record(item.pairedBaseline, baseline, outcomes[key]);
        }
      }
      if (predicted) fixturesWithAnyPrediction++;
    }
    for (const game of games.slice(start, end)) {
      history.push(game);
      const league = leagues.get(game.leagueId) || { count: 0, draw: 0, over25: 0 };
      league.count++; league.draw += Number(game.homeScore === game.awayScore);
      league.over25 += Number(game.homeScore + game.awayScore > 2.5);
      leagues.set(game.leagueId, league);
    }
    start = end;
  }
  return {
    fixtures: games.length, leagues: leagues.size,
    fixturesWithAnyPrediction, fixturesFullyAbstained: games.length - fixturesWithAnyPrediction,
    methodology: {
      history: 'Strictly earlier kickoff timestamps; all games at the same timestamp excluded.',
      availabilityAssumption: 'Earlier-kickoff final scores are assumed available. Completion/publication times are not supplied.',
      baseline: 'Expanding same-league empirical event frequency, without smoothing; unavailable before first prior league result.',
      comparison: 'Use paired metrics for model versus baseline on identical fixtures.',
      probabilities: 'Model percentages divided by 100; report probabilities are fractions.',
      logLoss: `Natural logarithm, probabilities clipped to [${EPSILON}, 1 - ${EPSILON}] for log loss only.`,
      interpretation: 'Descriptive evaluation of supplied data only; no claim of validated or future performance.'
    },
    markets: Object.fromEntries(MARKETS.map(key => {
      const item = stats[key];
      return [key, {
        abstentions: item.abstentions,
        coverage: games.length ? item.model.count / games.length : null,
        baselineUnavailable: games.length - item.baseline.count,
        model: summarize(item.model), baseline: summarize(item.baseline),
        paired: { model: summarize(item.pairedModel), baseline: summarize(item.pairedBaseline) }
      }];
    }))
  };
}

async function main() {
  const args = process.argv.slice(2);
  if (args.length === 1 && ['--help', '-h'].includes(args[0])) {
    console.log('Usage: node server/backtest.js <normalized-games.json>\nOutputs JSON evaluation for draw and over 2.5 goals.');
    return;
  }
  if (args.length !== 1) throw new Error('Usage: node server/backtest.js <normalized-games.json>');
  const games = validate(JSON.parse(await readFile(args[0], 'utf8')));
  const { soccerPrediction } = await import('./soccer-model.js');
  if (typeof soccerPrediction !== 'function') throw new Error('soccer-model.js must export soccerPrediction.');
  console.log(JSON.stringify(await evaluate(games, soccerPrediction), null, 2));
}

main().catch(error => {
  console.error(`Backtest failed: ${error.message}`);
  process.exitCode = 1;
});
