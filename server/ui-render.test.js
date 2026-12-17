import test from 'node:test';
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createServer } from 'vite';

test('history survives refresh with legacy and incomplete saved records', async t => {
  const vite = await createServer({ server: { middlewareMode: true, hmr: false, ws: false, watch: null } });
  t.after(() => vite.close());
  const { BookingHistory } = await vite.ssrLoadModule('/src/Automation.jsx');
  const selection = { home: 'Home team', away: 'Away team', label: 'Saved selection', probability: 71 };
  const base = { code: 'TESTONLY', created_at: '2026-12-01T12:00:00Z', expires_at: '2026-12-02T12:00:00Z', stake: 0 };
  const render = bookings => renderToStaticMarkup(createElement(BookingHistory, { bookings }));

  for (const details of [{ selection }, { selections: [selection] }]) {
    assert.match(render([{ ...base, ...details }]), /Home team/);
  }
  for (const details of [{}, { selections: null }, { selections: [] }, { selections: [null] },
    { selections: [{ ...selection, probability: undefined }] }]) {
    const html = render([{ ...base, ...details }, { ...base, code: 'ANOTHER', selections: [selection] }]);
    assert.match(html, /Saved record details are unavailable/);
    assert.match(html, /Home team/);
    assert.doesNotMatch(html, /NaN/);
  }
  assert.match(render([null]), /Saved record details are unavailable/);
  assert.match(render(undefined), /History is temporarily unavailable/);
  assert.match(render([]), /Verified codes will appear here/);

  // Pagination: 12 bookings render 5 per page with Previous/Next controls.
  const many = Array.from({ length: 12 }, (_, i) => ({
    ...base, code: 'CODE' + String(i).padStart(2, '0'),
    created_at: new Date(Date.parse(base.created_at) - i * 60000).toISOString(),
    selections: [{ ...selection, home: 'Team ' + i }],
  }));
  const page = render(many);
  assert.match(page, /Showing 1–5 of 12 bookings/);
  assert.match(page, /Page 1 of 3/);
  assert.match(page, /Team 0/);
  assert.doesNotMatch(page, /Team 5/);
  assert.match(page, /aria-label="Booking history pages"/);
  // No manual settlement controls: tickets settle automatically.
  assert.doesNotMatch(page, /Auto-settle|settle-btn|>Won<|>Lost</);
});
