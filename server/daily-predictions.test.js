import test from 'node:test';
import assert from 'node:assert/strict';
import { createDailyPredictions } from './daily-predictions.js';
const fixture = (id, extra = {}) => ({ id, state: 'pre', home: 'Home', away: 'Away', kickoff: new Date(Date.now() + 86400000).toISOString(), ...extra });
const setup = (extra = {}) => {
  const rows = {}; let calls = 0;
  const store = { list: async () => ({ ...rows }), fixtures: async () => {}, history: async () => {}, save: async (_date, f, p) => { rows[f.id] = p; } };
  const feed = { history: async () => { calls++; return []; } };
  const daily = createDailyPredictions({ store, feed, predict: () => ({ state: 'ready', markets: [] }), ...extra });
  return { daily, rows, calls: () => calls, store, feed };
};
test('concurrent daily starts share work; reruns reuse persisted predictions and skip live games', async () => {
  const s = setup(), fixtures = [fixture('a'), fixture('live', { state: 'in' })];
  const job = s.daily.start('2026-12-01', fixtures);
  assert.equal(s.daily.start('2026-12-01', fixtures), job);
  await s.daily.wait(); assert.equal(s.calls(), 1); assert.equal(job.saved, 1); assert.equal(job.skipped, 1);
  s.daily.start('2026-12-01', fixtures); await s.daily.wait(); assert.equal(s.calls(), 1);
  // Simulate an API restart with the same durable store.
  const restarted = createDailyPredictions({ store: s.store, feed: s.feed });
  restarted.start('2026-12-01', fixtures); await restarted.wait(); assert.equal(s.calls(), 1);
});
test('a fixture starting while history loads is never published as a fresh pre-match prediction', async () => {
  const f = fixture('starts');
  const s = setup({ feed: { history: async () => { f.state = 'in'; return []; } } });
  const job = s.daily.start('2026-12-01', [f]); await s.daily.wait();
  assert.equal(Object.keys(s.rows).length, 0); assert.equal(job.skipped, 1);
});
test('save failure is visible and never counted as saved; later fixtures still finish', async () => {
  const s = setup(); s.store.save = async (_date, f, p) => { if (f.id === 'bad') throw new Error('disk unavailable'); s.rows[f.id] = p; };
  const job = s.daily.start('2026-12-01', [fixture('bad'), fixture('good')]); await s.daily.wait();
  assert.equal(job.state, 'partial'); assert.equal(job.saved, 1); assert.equal(job.failed, 1); assert.equal(job.processed, 2);
  assert.match(job.errors.bad, /Analysis unavailable/);
  assert.doesNotMatch(JSON.stringify(job), /disk unavailable/);
});
test('database outage fails the job before computations instead of claiming success', async () => {
  const s = setup(); s.store.list = async () => { throw new Error('database offline'); };
  const job = s.daily.start('2026-12-01', [fixture('a')]); await s.daily.wait();
  assert.equal(job.state, 'failed'); assert.equal(job.saved, 0); assert.equal(s.calls(), 0);
});
