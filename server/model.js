export function predict(fixture, homeResults, awayResults) {
  const cutoff = Math.min(Date.now(), Date.parse(fixture.kickoff));
  const history = (rows, team) => rows.filter(e =>
    e.intHomeScore != null && e.intAwayScore != null &&
    Date.parse(`${e.dateEvent}T${e.strTime || '00:00:00'}Z`) < cutoff &&
    [String(e.idHomeTeam), String(e.idAwayTeam)].includes(String(team))
  ).slice(0, 10).map(e => {
    const home = String(e.idHomeTeam) === String(team);
    return { scored: Number(home ? e.intHomeScore : e.intAwayScore), conceded: Number(home ? e.intAwayScore : e.intHomeScore) };
  }).filter(e => Number.isFinite(e.scored) && Number.isFinite(e.conceded));
  const h = history(homeResults, fixture.homeId), a = history(awayResults, fixture.awayId);
  if (h.length < 4 || a.length < 4) return { markets: [], reason: 'At least four completed games per team are required.', sample: [h.length, a.length] };
  const mean = (rows, field) => rows.reduce((sum, row) => sum + row[field], 0) / rows.length;
  const homeMean = (mean(h, 'scored') + mean(a, 'conceded')) / 2;
  const awayMean = (mean(a, 'scored') + mean(h, 'conceded')) / 2;
  const markets = [];
  const add = (key, label, probability, category) => markets.push({ id: `${fixture.id}:${key}`, key, label, probability: Math.round(probability * 1000) / 10, category });
  if (fixture.sport === 'soccer') {
    const poisson = (lambda) => { const values = [Math.exp(-lambda)]; for (let i = 1; i < 35; i++) values.push(values[i - 1] * lambda / i); return values; };
    const hp = poisson(homeMean), ap = poisson(awayMean);
    let draw = 0, over = 0, btts = 0;
    hp.forEach((p, i) => ap.forEach((q, j) => { if (i === j) draw += p * q; if (i + j > 2) over += p * q; if (i > 0 && j > 0) btts += p * q; }));
    add('draw', 'Full-time draw', draw, 'draw');
    add('over25', 'Over 2.5 goals', over, 'totals');
    add('under25', 'Under 2.5 goals', 1 - over, 'totals');
    add('btts', 'Both teams to score — Yes', btts, 'goals');
  } else {
    const totals = [...h, ...a].map(r => r.scored + r.conceded);
    const line = Math.floor(homeMean + awayMean) + 0.5;
    const hits = totals.filter(n => n > line).length;
    add('over', `Over ${line} points`, hits / totals.length, 'totals');
    add('under', `Under ${line} points`, 1 - hits / totals.length, 'totals');
  }
  return { markets, sample: [h.length, a.length], expectedTotal: +(homeMean + awayMean).toFixed(2), method: fixture.sport === 'soccer' ? 'Independent Poisson model using recent scoring and conceding averages. Uncalibrated estimates.' : 'Recent-game total hit rates at a model-derived line, not a bookmaker line.', generatedAt: new Date().toISOString() };
}
