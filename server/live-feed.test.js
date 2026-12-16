import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeEvent, createLiveFeed, dayOf, validDate } from './live-feed.js';

const event = (overrides = {}) => ({ id: '123', uid: 's:600~l:700~e:123', date: '2026-12-01T20:00Z', season: { year: 2026 },
  competitions: [{ altGameNote: 'English Premier League', status: { type: { state: 'pre', name: 'STATUS_SCHEDULED' } },
    competitors: [{ homeAway: 'away', score: '0', team: { id: '2', displayName: 'Away' } }, { homeAway: 'home', score: '0', team: { id: '1', displayName: 'Home' } }] }], ...overrides });
test('normalizes home/away by identity and ignores pre-match zero placeholders', () => {
  const f = normalizeEvent(event(), 'soccer');
  assert.equal(f.home, 'Home'); assert.equal(f.away, 'Away');
  assert.equal(f.homeScore, null); assert.equal(f.leagueSlug, 'eng.1');
  assert.equal(f.leagueId, 'soccer:700');
});
test('keeps live scores/clock; postponed and penalty finals cannot masquerade as regulation games', () => {
  const e = event(); e.competitions[0].status = { displayClock: "72'", type: { name: 'STATUS_SECOND_HALF', state: 'in' } };
  e.competitions[0].competitors[1].score = { value: 2 };
  const f = normalizeEvent(e, 'soccer'); assert.equal(f.homeScore, 2); assert.equal(f.clock, "72'");
  e.competitions[0].status.type = { name: 'STATUS_POSTPONED', state: 'pre' };
  assert.equal(normalizeEvent(e, 'soccer').state, 'paused');
  e.competitions[0].status.type = { name: 'STATUS_FINAL_PENALTIES', completed: true };
  assert.equal(normalizeEvent(e, 'soccer').regulationComplete, false);
});
test('validates calendar dates and uses Lagos midnight', () => {
  assert.equal(validDate('2026-02-30'), false); assert.equal(validDate('2026-12-01'), true);
  assert.equal(dayOf('2026-11-30T23:30Z'), '2026-12-01');
});
test('daily feed deduplicates dates, filters local day and reports partial outages', async () => {
  let calls = 0;
  const feed = createLiveFeed({ fetcher: async url => {
    calls++; if (url.includes('wnba')) return { ok: false, status: 503 };
    return { ok: true, json: async () => ({ events: url.includes('/soccer/') ? [event(), event({ id: 'old', date: '2026-11-30T10:00Z' })] : [] }) };
  } });
  const data = await feed.daily('2026-12-01');
  assert.equal(data.fixtures.length, 1); assert.equal(data.errors.length, 2); assert.equal(calls, 10);
});
test('all failed feeds produce an error rather than a successful empty day', async () => {
  const feed = createLiveFeed({ fetcher: async () => ({ ok: false, status: 503 }) });
  await assert.rejects(feed.daily('2026-12-01'), /All live-score feeds/);
});
