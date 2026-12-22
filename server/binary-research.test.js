import test from 'node:test';
import assert from 'node:assert/strict';
import { orderFlowReading, recordOrderFlowChecks, readResearchState,
  ORDERFLOW_SETUP } from './binary-research.js';

const B = 1800000000; // boundary epoch seconds
const trade = (secBefore, side, size) =>
  ({ timeMs: (B - secBefore) * 1000, side, size, price: 100 });
// Prior buckets: 1 unit each. Final 15s: taker buys dominate.
// Coinbase side is the maker side: side 'sell' = taker buy.
const prior = [20, 35, 50, 65].map(s => trade(s, 'sell', 1));

test('order-flow: strong taker-buy imbalance on unusual volume signals CALL', () => {
  const r = orderFlowReading([...prior, trade(5, 'sell', 9), trade(3, 'buy', 1)], B);
  assert.equal(r.imbalance, 0.8);
  assert.equal(r.volumeGate, true);
  assert.equal(r.direction, 'CALL');
});

test('order-flow: taker-sell imbalance signals PUT; weak or quiet flow does not', () => {
  const put = orderFlowReading([...prior, trade(5, 'buy', 9), trade(3, 'sell', 1)], B);
  assert.equal(put.direction, 'PUT');
  const weak = orderFlowReading([...prior, trade(5, 'sell', 6), trade(3, 'buy', 4)], B);
  assert.equal(weak.direction, null, 'imbalance 0.2 is below the 0.6 bar');
  const quiet = orderFlowReading([...prior, trade(5, 'sell', 1.9), trade(3, 'buy', 0.1)], B);
  assert.equal(quiet.direction, null, 'volume under 3x median never signals');
  const none = orderFlowReading([], B);
  assert.equal(none.imbalance, null);
  assert.equal(none.direction, null);
});

test('order-flow: trades at or after the boundary never count (no lookahead)', () => {
  const r = orderFlowReading([...prior,
    { timeMs: B * 1000, side: 'sell', size: 100, price: 100 },
    trade(5, 'sell', 1)], B);
  assert.equal(r.totalVolume, 1);
  assert.equal(r.direction, null);
});

function fakePool(rows = []) {
  const state = { inserts: [] };
  return { state,
    async query() { return [[]]; },
    async execute(sql, args = []) {
      if (sql.includes('INSERT IGNORE INTO binary_research_signals')) {
        state.inserts.push(args); return [{ affectedRows: 1 }];
      }
      if (sql.includes('FROM binary_research_signals')) return [rows];
      return [{ affectedRows: 1 }];
    } };
}

test('research recording stores checks and only signals carry an entry price', async () => {
  const pool = fakePool();
  const stored = await recordOrderFlowChecks(pool, { boundaryMs: B * 1000, readings: [
    { pair: 'BTC/USD', price: 100, reading: orderFlowReading(
      [...prior, trade(5, 'sell', 9), trade(3, 'buy', 1)], B) },
    { pair: 'ETH/USD', price: 50, reading: orderFlowReading([], B) },
  ] });
  assert.equal(pool.state.inserts.length, 2, 'every boundary check is recorded');
  assert.equal(stored.length, 1);
  assert.equal(stored[0].setup, ORDERFLOW_SETUP.id);
  assert.equal(stored[0].shadow, true);
  assert.equal(pool.state.inserts[1][3], null, 'no-signal check has no entry price');
});

test('research state tallies its own record and renders without NaN', async t => {
  const { createElement } = await import('react');
  const { renderToStaticMarkup } = await import('react-dom/server');
  const { createServer } = await import('vite');
  const vite = await createServer({ server: { middlewareMode: true, hmr: false, ws: false, watch: null } });
  t.after(() => vite.close());
  const { ResearchSection } = await vite.ssrLoadModule('/src/BinaryTrader.jsx');
  const rows = [
    { asset: 'BTC/USD', direction: 'CALL', entry_price: 100, exit_price: 101,
      result: 'won', window_start: new Date(B * 1000),
      expires_at: new Date(B * 1000 + 60000), imbalance: 0.8, trade_count: 9 },
    { asset: 'ETH/USD', direction: null, entry_price: null, exit_price: null,
      result: null, window_start: new Date(B * 1000),
      expires_at: new Date(B * 1000 + 60000), imbalance: 0.1, trade_count: 3 },
  ];
  const state = await readResearchState(fakePool(rows), { now: () => B * 1000 });
  assert.equal(state.record.won, 1);
  assert.equal(state.checks, 2);
  assert.equal(state.promotion.bar, 200);
  const html = renderToStaticMarkup(createElement(ResearchSection, { research: state }));
  assert.match(html, /research shadow/i);
  assert.match(html, /never Telegram/);
  assert.doesNotMatch(html, /NaN|undefined/);
  const empty = renderToStaticMarkup(createElement(ResearchSection,
    { research: await readResearchState(fakePool(), { now: () => B * 1000 }) }));
  assert.match(empty, /first boundary check/);
  assert.doesNotMatch(empty, /NaN|undefined/);
});
