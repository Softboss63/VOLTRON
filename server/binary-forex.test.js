import test from 'node:test';
import assert from 'node:assert/strict';
import { forexClock, evaluateForex, fetchForexCandles, runForexShadow,
  readForexState, promotionState, forexTally, FOREX_PAIRS } from './binary-forex.js';

// Monday 2026-12-21 13:00 UTC — a real 5-minute boundary in the overlap.
const B = Date.parse('2026-12-21T13:00:00Z') / 1000;
const GBP = FOREX_PAIRS[0], JPY = FOREX_PAIRS[1];

// A quiet series that flushes hard into the boundary: real OHLC variance,
// expanding ATR, RSI deep in Strong. `up` mixes counter-moves in to land
// the reading in a looser crypto tier instead.
function series({ end = B, base = 1.34, dir = -1, step = 0.0012, up = null, flat = false } = {}) {
  const closes = []; let p = base;
  for (let i = 0; i < 200; i++) {
    if (flat) { /* degenerate feed */ }
    else if (i < 186) p += (i % 2 ? 1 : -1) * base * 0.000075;
    else if (up != null) p += (i % 3 === 0 ? up : -step);
    else if (i >= 190) p += dir * step;
    closes.push(p);
  }
  return closes.map((c, i) => {
    const w = flat ? 0 : i >= 186 ? step * 1.4 : base * 0.0001;
    return { time: end - 60 * (200 - i), open: c, high: c + w / 2, low: c - w / 2, close: c };
  });
}
// Twelve Data's real shape: string prices, 'YYYY-MM-DD HH:mm:ss' candle
// starts in UTC, meta + values + status.
const tdPayload = (candles, symbol) => ({
  meta: { symbol, interval: '1min', currency: 'USD', exchange_timezone: 'UTC',
    exchange: 'Forex', type: 'Physical Currency' },
  values: candles.map(c => ({
    datetime: new Date(c.time * 1000).toISOString().slice(0, 19).replace('T', ' '),
    open: c.open.toFixed(5), high: c.high.toFixed(5),
    low: c.low.toFixed(5), close: c.close.toFixed(5) })),
  status: 'ok',
});
const ok = body => ({ ok: true, status: 200, json: async () => body });

function fakePool() {
  const state = { signals: [], summary: null, writes: [] };
  return { state,
    async query() { return [[]]; },
    async execute(sql, args = []) {
      if (/^\s*(INSERT|UPDATE|DELETE)/.test(sql)) state.writes.push(sql.slice(0, 60));
      // Count columns like MySQL (PR #53's lesson).
      const insert = sql.match(/INSERT(?: IGNORE)? INTO \w+\s*\(([^)]*)\)\s*VALUES\s*\(/);
      if (insert) {
        let depth = 1, values = 1, placeholders = 0;
        for (let i = insert.index + insert[0].length; i < sql.length && depth; i++) {
          if (sql[i] === '(') depth++;
          else if (sql[i] === ')') depth--;
          else if (depth === 1 && sql[i] === ',') values++;
          else if (sql[i] === '?') placeholders++;
        }
        assert.equal(values, insert[1].split(',').length, 'column count');
        assert.equal(placeholders, args.length, 'placeholder count');
      }
      if (sql.includes('INSERT IGNORE INTO binary_forex_signals')) {
        if (state.signals.some(r => r.asset === args[0] && +r.window_start === +args[4]))
          return [{ affectedRows: 0 }];
        state.signals.push({ id: state.signals.length + 1, asset: args[0],
          direction: args[1], entry_price: args[2], reasons: args[3],
          window_start: args[4], expires_at: args[5], rsi: args[6],
          vol_ratio: args[7], regime: args[8], regime_direction: args[9],
          session: args[10], rollover: args[11], measured_win_rate: args[12],
          measured_n: args[13], result: null, exit_price: null });
        return [{ affectedRows: 1 }];
      }
      if (sql.startsWith('UPDATE binary_forex_signals SET result')) {
        const row = state.signals.find(r => r.id === args[2] && !r.result);
        if (!row) return [{ affectedRows: 0 }];
        row.result = args[0]; row.exit_price = args[1];
        return [{ affectedRows: 1 }];
      }
      if (sql.includes('INSERT INTO binary_forex_state')) {
        state.summary = args[0]; return [{ affectedRows: 1 }];
      }
      if (sql.includes('FROM binary_forex_state'))
        return [state.summary ? [{ summary: state.summary }] : []];
      if (sql.includes('COUNT(*) AS n FROM binary_forex_signals'))
        return [[{ n: state.signals.filter(r => !r.result).length }]];
      if (sql.includes('WHERE result IS NULL AND expires_at'))
        return [state.signals.filter(r => !r.result)];
      if (sql.includes('WHERE result IS NOT NULL'))
        return [state.signals.filter(r => r.result)];
      if (sql.includes('FROM binary_forex_signals ORDER BY window_start'))
        return [[...state.signals].reverse()];
      return [{ affectedRows: 1 }];
    } };
}

test('the market clock: weekend closed, rollover flagged, sessions named', () => {
  const at = s => forexClock(Date.parse(s));
  assert.equal(at('2026-12-19T12:00:00Z').open, false);           // Saturday
  assert.equal(at('2026-12-18T22:00:00Z').open, false);           // Friday close
  assert.equal(at('2026-12-18T21:55:00Z').open, true);
  assert.equal(at('2026-12-20T21:55:00Z').open, false);           // Sunday, not yet
  assert.equal(at('2026-12-19T12:00:00Z').reopensAt, '2026-12-20T22:00:00.000Z');
  assert.equal(at('2026-12-21T22:30:00Z').rollover, true);
  assert.equal(at('2026-12-21T03:00:00Z').session, 'asian');
  assert.equal(at('2026-12-21T09:00:00Z').session, 'london');
  assert.equal(at('2026-12-21T14:00:00Z').session, 'overlap');
  assert.equal(at('2026-12-21T19:00:00Z').session, 'new-york');
});

test('Strong signals carry the pair\'s own label, never crypto\'s', () => {
  const call = evaluateForex(GBP, series(), B);
  assert.equal(call.signal.direction, 'CALL');
  assert.equal(call.signal.confidencePercent, 57.6);
  assert.equal(call.signal.measured.n, 250);
  assert.equal(call.signal.shadow, true);
  assert.match(call.signal.reasons.join(' '), /57\.6% over 250 backtested trades \(train 59%, holdout 55\.7%\)/);
  assert.doesNotMatch(call.signal.reasons.join(' '), /2,116|Coinbase/);
  const put = evaluateForex(JPY, series({ base: 156.2, dir: 1, step: 0.14 }), B);
  assert.equal(put.signal.direction, 'PUT');
  assert.equal(put.signal.confidencePercent, 56.3);
  assert.equal(put.signal.measured.n, 355);
});

test('looser tiers and degenerate feeds don\'t signal', () => {
  const tier2 = evaluateForex(GBP, series({ step: 0.0008, up: 0.0006 }), B);
  assert.equal(tier2.signal, null);
  assert.match(tier2.reason, /forex has no Tier 2/);
  const flat = evaluateForex(GBP, series({ flat: true }), B);
  assert.equal(flat.signal, null);
  assert.match(flat.reason, /degenerate/);
  const quiet = evaluateForex(GBP, series({ step: 0.00001 }), B);
  assert.equal(quiet.signal, null);
});

test('Twelve Data parsing: UTC starts, string prices, key in the header', async () => {
  let seen;
  const fetcher = async (url, opts) => { seen = { url, opts };
    return ok(tdPayload(series(), 'GBP/USD')); };
  const candles = await fetchForexCandles(GBP, 'test-key-only', fetcher);
  assert.equal(candles.length, 200);
  assert.equal(candles.at(-1).time, B - 60);
  assert.ok(Number.isFinite(candles.at(-1).close));
  assert.match(seen.url, /symbol=GBP%2FUSD&interval=1min&outputsize=300&timezone=UTC/);
  assert.doesNotMatch(seen.url, /test-key-only/);
  assert.equal(seen.opts.headers.Authorization, 'apikey test-key-only');
  await assert.rejects(fetchForexCandles(GBP, 'k', async () =>
    ({ ok: false, status: 429, json: async () => ({ status: 'error', code: 429, message: 'credits' }) })),
    /unavailable for GBP\/USD \(429\)/);
});

test('without a key the engine is dark: zero calls, zero writes, honest state', async () => {
  const pool = fakePool(); let calls = 0;
  const result = await runForexShadow(pool, { sleep: async () => {}, fetcher: async () => { calls++; },
    now: () => B * 1000, target: B * 1000, apiKey: '' });
  assert.equal(result.state, 'awaiting-feed');
  assert.equal(calls, 0);
  assert.equal(pool.state.writes.length, 0);
  const page = await readForexState(pool, { now: () => B * 1000, apiKey: '' });
  assert.equal(page.state, 'awaiting-feed');
  assert.match(page.feedNote, /next 5-minute boundary starts the shadow log/);
  assert.deepEqual(page.pairs.map(p => [p.pair, p.measured.winRate, p.measured.n]),
    [['GBP/USD', 57.6, 250], ['USD/JPY', 56.3, 355]]);
  assert.equal(page.promotion.settled, 0);
  assert.equal(page.promotion.needed, 200);
  assert.equal(page.promotion.eligible, false);
});

test('a closed market fetches nothing and invents nothing', async () => {
  const pool = fakePool(); let calls = 0;
  const saturday = Date.parse('2026-12-19T12:00:00Z');
  const result = await runForexShadow(pool, { sleep: async () => {}, fetcher: async () => { calls++; },
    now: () => saturday, target: saturday, apiKey: 'k' });
  assert.equal(result.state, 'closed');
  assert.equal(calls, 0);
  const page = await readForexState(pool, { now: () => saturday, apiKey: 'k' });
  assert.equal(page.state, 'closed');
  assert.equal(page.reopensAt, '2026-12-20T22:00:00.000Z');
  assert.ok(page.pairs.every(p => p.price == null && !p.signal));
});

test('boundary cycle stores shadow signals, dedupes, and settles from the next series', async () => {
  const pool = fakePool();
  const feed = candlesBySymbol => async url => {
    const symbol = decodeURIComponent(url.match(/symbol=([^&]+)/)[1]);
    return ok(tdPayload(candlesBySymbol[symbol], symbol));
  };
  const gbp = series(), jpy = series({ base: 156.2, dir: 1, step: 0.14 });
  const first = await runForexShadow(pool, { sleep: async () => {},
    fetcher: feed({ 'GBP/USD': gbp, 'USD/JPY': jpy }),
    now: () => B * 1000 + 9000, target: B * 1000, apiKey: 'k' });
  assert.equal(first.state, 'active');
  assert.equal(first.stored.length, 2);
  assert.ok(first.stored.every(s => s.shadow && s.session === 'overlap' && !s.rollover));
  // The same boundary again stores nothing twice.
  const again = await runForexShadow(pool, { sleep: async () => {},
    fetcher: feed({ 'GBP/USD': gbp, 'USD/JPY': jpy }),
    now: () => B * 1000 + 9000, target: B * 1000, apiKey: 'k' });
  assert.equal(again.stored.length, 0);

  // Next boundary: the series now contains the exit candles. GBP bounced
  // (CALL wins), JPY kept running (PUT loses).
  const extend = (candles, exitClose) => [...candles,
    { time: B, open: candles.at(-1).close, high: exitClose + 0.0004,
      low: exitClose - 0.0004, close: exitClose },
    ...[1, 2, 3, 4].map(i => ({ time: B + 60 * i, open: exitClose,
      high: exitClose + 0.0002, low: exitClose - 0.0002, close: exitClose }))];
  const next = await runForexShadow(pool, { sleep: async () => {},
    fetcher: feed({ 'GBP/USD': extend(gbp, gbp.at(-1).close + 0.001),
      'USD/JPY': extend(jpy, jpy.at(-1).close + 0.1) }),
    now: () => (B + 300) * 1000 + 9000, target: (B + 300) * 1000, apiKey: 'k' });
  assert.equal(next.settledCount, 2);
  const page = await readForexState(pool, { now: () => (B + 300) * 1000 + 60000, apiKey: 'k' });
  assert.deepEqual([page.record.won, page.record.lost, page.record.n], [1, 1, 2]);
  assert.equal(page.record.winRate, 50);
  assert.equal(page.promotion.remaining, 198);
  assert.equal(page.bySession.overlap.n, 2);
  assert.equal(page.history.length >= 2, true);
});

test('rollover candidates log separately and never reach the record', async () => {
  const pool = fakePool();
  const R = Date.parse('2026-12-21T22:30:00Z') / 1000;
  const gbp = series({ end: R });
  const fetcher = async url => ok(tdPayload(
    url.includes('GBP') ? gbp : series({ end: R, base: 156.2, step: 0.00001 }),
    'x'));
  const result = await runForexShadow(pool, { sleep: async () => {}, fetcher,
    now: () => R * 1000 + 9000, target: R * 1000, apiKey: 'k' });
  assert.equal(result.state, 'rollover');
  assert.equal(result.stored.length, 1);
  assert.equal(result.stored[0].rollover, true);
  // Settle it as a win at the next boundary; the record must not move.
  pool.state.signals[0].result = 'won';
  const page = await readForexState(pool, { now: () => R * 1000 + 60000, apiKey: 'k' });
  assert.equal(page.record.n, 0);
  assert.equal(page.promotion.settled, 0);
  assert.equal(page.rolloverLog.won, 1);
});

test('a dead feed skips the window with a reason instead of throwing', async () => {
  const pool = fakePool();
  const timeout = async () => { throw Object.assign(new Error('timed out'), { name: 'TimeoutError' }); };
  const result = await runForexShadow(pool, { sleep: async () => {}, fetcher: timeout,
    now: () => B * 1000 + 9000, target: B * 1000, apiKey: 'k' });
  assert.equal(result.stored.length, 0);
  assert.ok(result.assets.every(a => /skipped because/.test(a.reason)
    && /Crypto already finished/.test(a.reason)));
});

test('promotion needs 200 settled AND break-even, and it only ever advises', () => {
  const rows = (w, l) => [...Array(w).fill({ result: 'won' }), ...Array(l).fill({ result: 'lost' })];
  assert.equal(promotionState(forexTally(rows(115, 85))).eligible, true);   // 200, 57.5%
  assert.equal(promotionState(forexTally(rows(60, 40))).eligible, false);   // good rate, thin
  assert.equal(promotionState(forexTally(rows(105, 95))).eligible, false);  // 200, below bar
  assert.match(promotionState(forexTally([])).criteria, /switches nothing on by itself/);
});

test('the trader page renders every forex state without NaN or crypto labels', async t => {
  const { createElement } = await import('react');
  const { renderToStaticMarkup } = await import('react-dom/server');
  const { createServer } = await import('vite');
  const vite = await createServer({ server: { middlewareMode: true, hmr: false, ws: false, watch: null } });
  t.after(() => vite.close());
  const { ForexSection } = await vite.ssrLoadModule('/src/BinaryTrader.jsx');
  const render = forex => renderToStaticMarkup(createElement(ForexSection, { forex, now: B * 1000 }));

  const awaiting = render(await readForexState(fakePool(), { now: () => B * 1000, apiKey: '' }));
  assert.match(awaiting, /Awaiting data feed/);
  assert.match(awaiting, /57\.6%.*250 backtested/);
  assert.match(awaiting, /0 of 200 settled/);
  assert.doesNotMatch(awaiting, /NaN|2,116/);

  const saturday = Date.parse('2026-12-19T12:00:00Z');
  const closed = render(await readForexState(fakePool(), { now: () => saturday, apiKey: 'k' }));
  assert.match(closed, /Market closed/);
  assert.match(closed, /no Saturday confidence/i);
  assert.doesNotMatch(closed, /NO TRADE|NaN/);

  // Active shadow with a live signal and a forward record.
  const pool = fakePool();
  for (let i = 0; i < 30; i++) pool.state.signals.push({ id: i + 1,
    asset: i % 2 ? 'USD/JPY' : 'GBP/USD', direction: 'CALL', entry_price: 1.34,
    exit_price: 1.341, reasons: '[]', window_start: new Date((B - 86400 + i * 3600) * 1000),
    expires_at: new Date((B - 86400 + i * 3600 + 60) * 1000),
    result: i < 18 ? 'won' : 'lost', rsi: 20, vol_ratio: 1.6, regime: 'range',
    session: 'london', rollover: 0, measured_win_rate: 57.6, measured_n: 250 });
  const fetcher = async url => ok(tdPayload(
    url.includes('GBP') ? series() : series({ base: 156.2, step: 0.00001 }), 'x'));
  await runForexShadow(pool, { sleep: async () => {}, fetcher, now: () => B * 1000 + 9000, target: B * 1000, apiKey: 'k' });
  const active = render(await readForexState(pool, { now: () => B * 1000 + 60000, apiKey: 'k' }));
  assert.match(active, /Shadow — proving itself/);
  assert.match(active, /CALL ⬆ · shadow/);
  assert.match(active, /not sent to Telegram/);
  assert.match(active, /30 of 200 settled/);
  assert.match(active, /18W-12L · 60\.0% of 30 settled/);
  assert.match(active, /0\.8 pips/);
  assert.doesNotMatch(active, /NaN|undefined/);
});

test('the poll waits for Twelve Data to publish the boundary candle', async () => {
  // Production, 2026-12-21: crypto finished a few seconds past the
  // boundary and both pairs reported the candle unpublished, because the
  // feed only publishes a closed forex candle 20-30s after the minute.
  // One poll at +35s, never retries that would break the daily credits.
  const pool = fakePool();
  let clock = B * 1000 + 8000; const fetchedAt = [];
  const result = await runForexShadow(pool, {
    fetcher: async url => { fetchedAt.push(clock);
      const symbol = decodeURIComponent(url.match(/symbol=([^&]+)/)[1]);
      return ok(tdPayload(symbol === 'GBP/USD' ? series()
        : series({ base: 156.2, dir: 1, step: 0.14 }), symbol)); },
    now: () => clock,
    sleep: async ms => { clock += ms; },
    target: B * 1000, apiKey: 'k' });
  assert.deepEqual(fetchedAt, [B * 1000 + 35000, B * 1000 + 35000]);
  assert.equal(result.pollDelaySeconds, 35);
  assert.equal(result.stored.length, 2);
  const page = await readForexState(pool, { now: () => B * 1000 + 40000, apiKey: 'k' });
  assert.match(page.feedNote, /35 seconds past each 5-minute boundary/);
  assert.match(page.feedNote, /faster feed as well as a proven record/);
});
