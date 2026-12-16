import test from 'node:test';
import assert from 'node:assert/strict';
import { soccerPrediction } from './soccer-model.js';

const fixture = { id: 'target', homeId: '0', awayId: '1', leagueId: 'L',
  sport: 'soccer', kickoff: '2025-06-01T12:00:00Z' };
const options = { asOf: '2025-06-02T00:00:00Z' };
function history(homeScore = 2, awayScore = 1) {
  return Array.from({ length: 60 }, (_, i) => {
    const round = i % 30, home = Math.floor(round / 5), offset = round % 5 + 1;
    return { id: `g${i}`, homeId: String(home), awayId: String((home + offset) % 6),
      homeScore, awayScore, leagueId: 'L', sport: 'soccer', status: 'completed',
      kickoff: new Date(Date.UTC(2025, 3, 1 + i)).toISOString() };
  });
}
const prediction = (games = history(), f = fixture, o = options) => soccerPrediction(f, games, o);
const stable = result => { const { generatedAt, ...rest } = result; return rest; };
const close = (a, b) => assert.ok(Math.abs(a - b) < 1e-9, `${a} != ${b}`);
const probability = (r, key) => r.markets.find(m => m.key === key).probability;

test('normalized coherent grid markets, complements and fair odds; no straight winners', () => {
  const r = prediction();
  assert.equal(r.markets.length, 12);
  assert.equal(r.validation, 'unvalidated');
  assert.ok(Number.isFinite(Date.parse(r.generatedAt)));
  assert.ok(r.expectedTotal > 0);
  assert.ok(r.factors.every(s => typeof s === 'string'));
  assert.ok(r.warnings.every(s => typeof s === 'string'));
  assert.equal(new Set(r.markets.map(m => m.id)).size, 12);
  for (const m of r.markets) {
    assert.ok(m.probability > 0 && m.probability < 100);
    close(m.probability * m.fairOdds / 100, 1);
    assert.ok(m.id && m.key && m.label && m.category && m.source);
    assert.doesNotMatch(m.key + m.category, /winner|moneyline|straight/);
  }
  assert.equal(r.markets.find(m => m.key === 'draw').category, 'draw');
  for (const line of [15, 25, 35]) close(probability(r, `over${line}`) + probability(r, `under${line}`), 100);
  close(probability(r, 'btts_yes') + probability(r, 'btts_no'), 100);
  close(probability(r, 'draw') + probability(r, 'double_chance_12'), 100);
  close(probability(r, 'double_chance_1x') + probability(r, 'double_chance_x2'), 100 + probability(r, 'draw'));
  assert.ok(probability(r, 'over15') > probability(r, 'over25'));
  assert.ok(probability(r, 'over25') > probability(r, 'over35'));
});

test('strict cutoff excludes fixture, future, unfinished, other leagues/sports and malformed scores', () => {
  const games = history(), baseline = stable(prediction(games));
  const extra = [
    { id: fixture.id }, { kickoff: fixture.kickoff }, { kickoff: '2026-01-01' },
    { status: 'scheduled' }, { status: 'live' }, { leagueId: 'other' },
    { sport: 'basketball' }, { homeScore: null }, { homeScore: '2' },
    { awayScore: -1 }, { homeScore: 1.5 }, { kickoff: 'invalid' }, { homeId: '' }
  ].map((patch, i) => ({ ...games[0], id: `invalid${i}`, homeScore: 100, ...patch }));
  assert.deepEqual(stable(prediction([...games, ...extra])), baseline);
  const earlier = { asOf: '2025-05-15T00:00:00Z' };
  const poisoned = games.map(g => Date.parse(g.kickoff) >= Date.parse(earlier.asOf)
    ? { ...g, homeScore: 999 } : g);
  assert.deepEqual(stable(prediction(poisoned, fixture, earlier)), stable(prediction(games, fixture, earlier)));
});

test('default cutoff uses now, and supports numeric asOf', () => {
  const original = Date.now;
  try {
    Date.now = () => Date.parse('2025-05-15T00:00:00Z');
    assert.deepEqual(prediction(history(), fixture, {}), prediction(history(), fixture, { asOf: Date.now() }));
  } finally { Date.now = original; }
});

test('normalizes identities, deduplicates events and IDs without mutation or H2H amplification', () => {
  const games = history(), copy = structuredClone(games), baseline = stable(prediction(games));
  assert.deepEqual(stable(prediction([...games].reverse())), baseline);
  assert.deepEqual(stable(prediction([...games, ...games, { ...games[0], id: 'provider-copy' }])), baseline);
  assert.deepEqual(stable(prediction(games.map(g => ({ ...g, homeId: Number(g.homeId), awayId: Number(g.awayId), status: ' FT ', sport: 'Soccer' })))), baseline);
  assert.deepEqual(games, copy);
  assert.deepEqual(baseline.sample, [20, 20]);
  assert.ok(baseline.factors.some(s => /H2H diagnostic: 4 games/.test(s)));
});

test('abstains below 30 league games or 6 per team, accepts exact boundaries', () => {
  const games = history();
  const sparse = games.filter(g => g.homeId !== '0' && g.awayId !== '0')
    .concat(games.filter(g => g.homeId === '0' || g.awayId === '0').slice(0, 5));
  for (const rows of [[], games.slice(0, 29), sparse]) {
    const r = prediction(rows);
    assert.deepEqual(r.markets, []);
    assert.equal(r.expectedTotal, null);
    assert.ok(r.warnings.some(w => w.startsWith('Abstained:')));
  }
  assert.equal(prediction(games.slice(0, 30)).markets.length, 12);
  const six = [...sparse, games.filter(g => g.homeId === '0' || g.awayId === '0')[5]];
  assert.equal(prediction(six).sample[0], 6);
  assert.equal(prediction(six).markets.length, 12);
  for (const f of [{ ...fixture, kickoff: 'bad' }, { ...fixture, homeId: '1' }, { ...fixture, leagueId: '' }]) {
    assert.deepEqual(prediction(games, f).markets, []);
  }
  assert.deepEqual(prediction(games, fixture, { asOf: 'bad' }).markets, []);
});

test('learns positive, neutral and negative home advantage from balanced schedules', () => {
  const positive = prediction(history(3, 1)), neutral = prediction(history(1, 1));
  const negative = prediction(history(1, 3));
  assert.ok(probability(positive, 'double_chance_1x') > probability(positive, 'double_chance_x2') + 15);
  close(probability(neutral, 'double_chance_1x'), probability(neutral, 'double_chance_x2'));
  assert.ok(probability(negative, 'double_chance_1x') + 15 < probability(negative, 'double_chance_x2'));
});

test('recency changes fitted rates and zero-score history remains finite', () => {
  const games = history().map((g, i) => ({ ...g, homeScore: i < 30 ? 0 : 4 }));
  const reversed = games.map((g, i) => ({ ...g, homeScore: i < 30 ? 4 : 0 }));
  assert.ok(prediction(games).expectedTotal > prediction(reversed).expectedTotal);
  const zero = prediction(history(0, 0));
  assert.equal(zero.markets.length, 12);
  assert.ok(zero.markets.every(m => Number.isFinite(m.fairOdds)));
});
