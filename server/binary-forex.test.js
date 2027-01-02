import test from 'node:test';
import assert from 'node:assert/strict';
import { forexClock, evaluateForex, fetchForexCandles, runForexShadow,
  readForexState, promotionState, forexTally, FOREX_PAIRS,
  migrateForexTables, mergeFeedHealth, emptyFeedHealth,
  FOREX_RETRY_DAILY_CAP, confirmationShadowRecord,
  CONFIRMATION_SHADOW_SETUP } from './binary-forex.js';
import { forexSessions, sessionTierFor, isSuppressedCell } from './forex-sessions.js';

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
  const state = { signals: [], confirmationShadow: [], summary: null, writes: [] };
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
          session: args[10], setup: args[11], sessions: args[12],
          session_tier: args[13], rollover: args[14],
          measured_win_rate: args[15], measured_n: args[16],
          result: null, exit_price: null });
        return [{ affectedRows: 1 }];
      }
      if (sql.includes('INSERT IGNORE INTO binary_forex_confirmation_shadow')) {
        if (state.confirmationShadow.some(r => +r.window_start === +args[3]))
          return [{ affectedRows: 0 }];
        state.confirmationShadow.push({ id: state.confirmationShadow.length + 1,
          asset: args[0], direction: args[1], entry_price: args[2],
          window_start: args[3], expires_at: args[4], kind: args[5],
          dominant: args[6], score: args[7], similarity_band: args[8],
          invalidation: args[9], rsi: args[10], reasons: args[11],
          result: null, exit_price: null });
        return [{ affectedRows: 1 }];
      }
      if (sql.startsWith('UPDATE binary_forex_confirmation_shadow SET result')) {
        const row = state.confirmationShadow.find(r => r.id === args[2] && !r.result);
        if (!row) return [{ affectedRows: 0 }];
        row.result = args[0]; row.exit_price = args[1];
        return [{ affectedRows: 1 }];
      }
      if (sql.includes('FROM binary_forex_confirmation_shadow WHERE result IS NULL'))
        return [state.confirmationShadow.filter(r => !r.result)];
      if (sql.includes('FROM binary_forex_confirmation_shadow'))
        return [[...state.confirmationShadow].sort((a, b) =>
          Date.parse(b.window_start) - Date.parse(a.window_start))];
      if (sql.includes('SET delivered=?')) {
        const row = state.signals.find(r => r.asset === args[5]
          && +r.window_start === +args[6] && r.setup === args[7]);
        if (!row) return [{ affectedRows: 0 }];
        row.delivered = args[0]; row.telegram_sent = args[1];
        row.delivery_age_seconds = args[2]; row.delivery_note = args[3];
        row.telegram_delivered_at = args[4];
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
      if (sql.includes('COUNT(*) AS telegram_n FROM binary_forex_signals'))
        return [[{ telegram_n: state.signals.filter(r => Number(r.delivered) && Number(r.telegram_sent) > 0).length }]];
      if (sql.includes('COUNT(*) AS n FROM binary_forex_signals'))
        return [[{ n: state.signals.filter(r => !r.result).length }]];
      if (sql.includes('WHERE result IS NULL AND expires_at'))
        return [state.signals.filter(r => !r.result)];
      if (sql.includes('WHERE result IS NOT NULL'))
        return [state.signals.filter(r => r.result)];
      if (sql.includes('WHERE delivered = 1 AND telegram_sent > 0'))
        return [state.signals.filter(r => Number(r.delivered) && Number(r.telegram_sent) > 0)
          .sort((a, b) => Date.parse(b.telegram_delivered_at || b.window_start)
            - Date.parse(a.telegram_delivered_at || a.window_start))];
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
  assert.equal(call.signal.confidencePercent, 54.9);
  assert.equal(call.signal.measured.n, 579);
  assert.equal(call.signal.shadow, false);
  assert.match(call.signal.reasons.join(' '), /54\.9% over 579 backtested trades \(January–10 July 52\.1%, recent holdout 59\.5%\)/);
  assert.match(call.signal.reasons.join(' '), /below the 55\.6% break-even/);
  assert.match(call.signal.reasons.join(' '), /forward record for this tier decides/);
  assert.doesNotMatch(call.signal.reasons.join(' '), /2,116|Coinbase/);
  const put = evaluateForex(JPY, series({ base: 156.2, dir: 1, step: 0.14 }), B);
  assert.equal(put.signal.direction, 'PUT');
  assert.equal(put.signal.confidencePercent, 54.6);
  assert.equal(put.signal.measured.n, 780);
});

test('looser tiers signal with their own labels; degenerate feeds don\'t', () => {
  const tier2 = evaluateForex(GBP, series({ step: 0.0008, up: 0.0006 }), B);
  assert.ok(tier2.signal, 'Standard signals now, like crypto');
  assert.equal(tier2.signal.tier, 2);
  assert.equal(tier2.signal.tierName, 'Standard');
  assert.equal(tier2.signal.setup, 'forex-fade-1m-t2');
  assert.equal(tier2.signal.confidencePercent, 51.7);
  assert.equal(tier2.signal.measured.n, 632);
  assert.equal(tier2.signal.belowBreakEven, true);
  assert.match(tier2.signal.reasons.join(' '), /below the 55\.6% break-even/);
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
  assert.match(page.feedNote, /next 5-minute boundary starts checking/);
  assert.deepEqual(page.pairs.map(p => [p.pair, p.measured.winRate, p.measured.n]),
    [['GBP/USD', 54.9, 579], ['USD/JPY', 54.6, 780], ['EUR/GBP', 57.8, 187]]);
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

test('boundary cycle stores signals (shadow without a delivery channel), dedupes, and settles', async () => {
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
  assert.ok(first.stored.filter(s => s.pair === 'GBP/USD').every(s => s.shadow && !s.delivered && !s.rollover && /no delivery channel/.test(s.deliveryNote)));
  assert.ok(first.stored.filter(s => s.pair !== 'GBP/USD').every(s => s.shadow && !s.delivered && /shadow/.test(s.deliveryNote)));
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
  assert.deepEqual([page.record.won, page.record.lost, page.record.n], [1, 0, 1], 'headline record is GBP/USD only');
  assert.equal(page.record.winRate, 100);
  assert.equal(page.promotion.remaining, 199);
  assert.equal(page.pairs.find(x => x.pair === 'USD/JPY').record.lost, 1, 'shadow history preserved');
  assert.equal(page.bySession, undefined, 'sessions never leave the read model');
  assert.equal(page.session, undefined);
  assert.equal(page.deliveredRecord.n, 0);
  assert.equal(page.shadowRecord.n, 1);
  assert.equal(page.history.length, 0, 'shadow rows never enter Telegram history');
  assert.equal(page.telegramHistoryCount, 0);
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

test('promotion bar is recorded as overridden by Franklin 2026-12-29 approval', () => {
  const rows = (w, l) => [...Array(w).fill({ result: 'won' }), ...Array(l).fill({ result: 'lost' })];
  assert.equal(promotionState(forexTally(rows(115, 85))).eligible, true);   // 200, 57.5%
  assert.equal(promotionState(forexTally(rows(60, 40))).eligible, false);   // good rate, thin
  assert.equal(promotionState(forexTally(rows(105, 95))).eligible, false);  // 200, below bar
  assert.match(promotionState(forexTally([])).criteria, /Franklin approved Telegram delivery on 2026-12-29/);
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
  assert.match(awaiting, /54\.9%/); assert.match(awaiting, /579 backtested/);
  assert.match(awaiting, /below break-even/);
  assert.match(awaiting, /0 of 200 settled/);
  assert.doesNotMatch(awaiting, /NaN|2,116/);

  const saturday = Date.parse('2026-12-19T12:00:00Z');
  const closed = render(await readForexState(fakePool(), { now: () => saturday, apiKey: 'k' }));
  assert.match(closed, /Market closed/);
  assert.match(closed, /no closed market confidence/i);
  assert.match(closed, /Christmas, New Year and Good Friday holiday closures/i);
  assert.doesNotMatch(closed, /NO TRADE|NaN/);

  // Active shadow with a live signal and a forward record.
  const pool = fakePool();
  for (let i = 0; i < 30; i++) pool.state.signals.push({ id: i + 1,
    asset: i % 2 ? 'USD/JPY' : 'GBP/USD', direction: 'CALL', entry_price: 1.34,
    exit_price: 1.341, reasons: '[]', window_start: new Date((B - 86400 + i * 3600) * 1000),
    expires_at: new Date((B - 86400 + i * 3600 + 60) * 1000),
    result: i < 18 ? 'won' : 'lost', rsi: 20, vol_ratio: 1.6, regime: 'range',
    session: 'london', rollover: 0, measured_win_rate: 57.6, measured_n: 250 /* stored under the old label on purpose */ });
  const fetcher = async url => ok(tdPayload(
    url.includes('GBP') ? series() : series({ base: 156.2, step: 0.00001 }), 'x'));
  await runForexShadow(pool, { sleep: async () => {}, fetcher, now: () => B * 1000 + 9000, target: B * 1000, apiKey: 'k' });
  const active = render(await readForexState(pool, { now: () => B * 1000 + 60000, apiKey: 'k' }));
  assert.match(active, /Live — Telegram behind your switch/);
  assert.match(active, /CALL ⬆/);
  assert.match(active, /Shadow-logged, not sent/);
  assert.match(active, /15 settled forward/);
  assert.match(active, /9W-6L · 60\.0% of 15 settled/);
  assert.match(active, /SHADOW ONLY/);
  assert.match(active, /0\.8 pips/);
  assert.doesNotMatch(active, /NaN|undefined/);
});

test('the poll waits for Twelve Data to publish the boundary candle', async () => {
  // Production, 2026-12-21/22: crypto finished a few seconds past the
  // boundary and both pairs reported the candle unpublished; measured
  // first-seen latency ran 16.8-39.8s with 1 in 9 past 35s, so the first
  // poll moved to +50s with one bounded +80s retry (next tests).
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
  assert.deepEqual(fetchedAt, [B * 1000 + 35000, B * 1000 + 35000, B * 1000 + 35000], 'three pairs inside the EUR/GBP window');
  assert.equal(result.pollDelaySeconds, 35);
  assert.equal(result.stored.length, 3);
  const page = await readForexState(pool, { now: () => B * 1000 + 40000, apiKey: 'k' });
  assert.match(page.feedNote, /polls 35 seconds past each 5-minute boundary/);
  assert.match(page.feedNote, /retries once at \+50 seconds/);
  assert.match(page.feedNote, /45 seconds at send time is shadow-logged/);
});

// --- Visibility: the checks themselves -----------------------------------
// Strong fires a few times a day, so these tests hold the page to showing
// the work between signals: gates as numbers, a verdict per boundary with
// its reason, an hour of history, a countdown that admits the +35s poll,
// and stale readings with their age instead of blank cards.
const feedFor = (gbp, jpy, counter) => async url => { if (counter) counter.calls++;
  return ok(tdPayload(url.includes('GBP') ? gbp : jpy, 'x')); };
const boundaryRun = (pool, at, { gbp, jpy, counter, now } = {}) => runForexShadow(pool, {
  sleep: async () => {},
  fetcher: feedFor(gbp || series({ end: at, step: 0.00001 }),
    jpy || series({ end: at, base: 156.2, step: 0.00001 }), counter),
  now: () => now ?? at * 1000 + 36000, target: at * 1000, apiKey: 'k' });

test('the read model carries the gates, timing and expected frequency', async () => {
  const { tierForRsi, VOL_RATIO_MIN } = await import('./binary-analysis.js');
  const pool = fakePool();
  await boundaryRun(pool, B);
  const page = await readForexState(pool, { now: () => B * 1000 + 60000, apiKey: 'k' });
  // The page's numbers are the rule's numbers, not a copy that can drift.
  assert.deepEqual(page.gates, { rsiCall: 25, rsiPut: 75, volRatioMin: 1.2 });
  assert.equal(page.gates.volRatioMin, VOL_RATIO_MIN);
  assert.equal(tierForRsi(page.gates.rsiCall).tier, 1);
  assert.equal(tierForRsi(page.gates.rsiCall + 1).tier, 2);
  assert.equal(tierForRsi(page.gates.rsiPut).tier, 1);
  assert.equal(tierForRsi(page.gates.rsiPut - 1).tier, 2);
  assert.equal(page.pollDelaySeconds, 35);          // what the countdown targets
  assert.equal(page.retryDelaySeconds, 50);
  assert.equal(page.retryDailyCap, 70);
  assert.equal(page.lastPollDelaySeconds, 36);      // how late this poll really ran
  assert.equal(page.checkedAt, new Date(B * 1000 + 36000).toISOString());
  assert.equal(page.stale, false);
  // 6.7 measured per trading day, 6.3 counted after suppressing the
  // GBP/USD New York cell — the original window's 8-9 was the
  // favourable stretch talking.
  assert.equal(page.livePair, 'GBP/USD');
  assert.deepEqual(page.deliveryPairs, ['GBP/USD']);
  assert.deepEqual(page.shadowPairs, ['EUR/GBP', 'USD/JPY']);
  assert.equal(page.pairs.find(x => x.pair === 'GBP/USD').executionRole, 'live');
  assert.equal(page.pairs.find(x => x.pair === 'EUR/GBP').executionRole, 'shadow');
  assert.equal(page.expected.perTradingDay, 10.1);
  assert.match(page.expected.note, /10\.1 counted predictions a trading day/);
  assert.match(page.expected.note, /out of 288 five-minute boundaries/);
  // Full-sample labels, below break-even, with the holdout as context.
  assert.ok(page.pairs.filter(x => x.pair !== 'EUR/GBP').every(x => x.belowBreakEven));
  assert.equal(page.pairs.find(x => x.pair === 'EUR/GBP').belowBreakEven, false);
  assert.match(page.sampleNote, /Strong 54\.7% \(n=1,359; holdout 58\.0%\)/);
  assert.match(page.sampleNote, /Frequent 52\.6% \(n=2,255; holdout 51\.6%\)/);
  assert.match(page.promotion.criteria, /Franklin approved Telegram delivery on 2026-12-29/);
  assert.match(page.expected.note, /Frequency with honest labels/);
  // Gates arrive even when there's no feed to judge yet.
  const awaiting = await readForexState(fakePool(), { now: () => B * 1000, apiKey: '' });
  assert.deepEqual(awaiting.gates, page.gates);
  assert.deepEqual(awaiting.verdictHistory, []);
  assert.equal(awaiting.stale, null);
});

test('verdict history keeps the last twelve boundaries, newest first, for no extra credits', async () => {
  const pool = fakePool(); const counter = { calls: 0 };
  for (let i = 0; i < 14; i++) {
    const at = B + i * 300;
    // One real signal in the run, so the list has to carry both kinds.
    await boundaryRun(pool, at, { counter,
      gbp: i === 10 ? series({ end: at }) : undefined });
  }
  assert.equal(counter.calls, 42, 'three polls per boundary inside the EUR/GBP window');
  let page = await readForexState(pool, { now: () => (B + 13 * 300) * 1000 + 60000, apiKey: 'k' });
  assert.equal(page.verdictHistory.length, 12);
  assert.equal(page.verdictHistory[0].boundaryAt, new Date((B + 13 * 300) * 1000).toISOString());
  assert.equal(page.verdictHistory.at(-1).boundaryAt, new Date((B + 2 * 300) * 1000).toISOString());
  const signalCheck = page.verdictHistory.find(v => v.pairs.some(x => x.direction));
  assert.equal(signalCheck.pairs.find(x => x.pair === 'GBP/USD').direction, 'CALL');
  assert.equal(signalCheck.pairs.find(x => x.pair === 'GBP/USD').reason, null);
  const quiet = page.verdictHistory[0].pairs.find(x => x.pair === 'GBP/USD');
  assert.equal(quiet.rsi, 45);
  assert.match(quiet.reason, /isn't stretched enough/);
  // A rerun of the same boundary replaces its entry instead of doubling it.
  await boundaryRun(pool, B + 13 * 300);
  page = await readForexState(pool, { now: () => (B + 13 * 300) * 1000 + 60000, apiKey: 'k' });
  assert.equal(page.verdictHistory.length, 12);
  assert.equal(new Set(page.verdictHistory.map(v => v.boundaryAt)).size, 12);
});

test('a summary written before the buffer existed still seeds the list', async () => {
  const pool = fakePool();
  await boundaryRun(pool, B);
  const old = JSON.parse(pool.state.summary); delete old.verdictHistory;
  pool.state.summary = JSON.stringify(old);
  const page = await readForexState(pool, { now: () => B * 1000 + 60000, apiKey: 'k' });
  assert.equal(page.verdictHistory.length, 1);
  assert.equal(page.verdictHistory[0].pairs[0].rsi, 45);
  await boundaryRun(pool, B + 300);
  const next = await readForexState(pool, { now: () => (B + 300) * 1000 + 60000, apiKey: 'k' });
  assert.equal(next.verdictHistory.length, 2);
});

test('stale readings keep their data and gain an age, open market or weekend', async () => {
  const pool = fakePool();
  await boundaryRun(pool, B);
  const stale = await readForexState(pool, { now: () => B * 1000 + 40 * 60000, apiKey: 'k' });
  assert.equal(stale.stale, true);
  assert.equal(stale.readingsAgeSeconds, 2400);
  assert.equal(stale.pairs[0].rsi, 45, 'the old code blanked this');
  assert.ok(stale.pairs[0].price != null && stale.pairs[0].reason);

  const friday = fakePool();
  const F = Date.parse('2026-12-18T21:55:00Z') / 1000;   // last boundary before the close
  await boundaryRun(friday, F);
  const saturday = await readForexState(friday,
    { now: () => Date.parse('2026-12-19T12:00:00Z'), apiKey: 'k' });
  assert.equal(saturday.state, 'closed');
  assert.equal(saturday.stale, true);
  assert.equal(saturday.pairs[0].rsi, 45);
  assert.equal(saturday.verdictHistory.length, 1);
  assert.equal(saturday.lastBoundaryAt, new Date(F * 1000).toISOString());
});

test('the page shows the work: verdict, gates, countdown gap, history and staleness', async t => {
  const { createElement } = await import('react');
  const { renderToStaticMarkup } = await import('react-dom/server');
  const { createServer } = await import('vite');
  const vite = await createServer({ server: { middlewareMode: true, hmr: false, ws: false, watch: null } });
  t.after(() => vite.close());
  const { ForexSection } = await vite.ssrLoadModule('/src/BinaryTrader.jsx');
  const render = (forex, now) => renderToStaticMarkup(createElement(ForexSection, { forex, now }));
  const read = (pool, now) => readForexState(pool, { now: () => now, apiKey: 'k' });

  // A quiet boundary, two minutes on. This is most of the day, so it has to
  // read as a prediction the user can see. B is 13:00Z, 14:00 WAT.
  const pool = fakePool();
  await boundaryRun(pool, B - 300);
  await boundaryRun(pool, B);
  const quiet = render(await read(pool, B * 1000 + 120000), B * 1000 + 120000);
  assert.match(quiet, /14:00 WAT verdict/);
  assert.match(quiet, /No trade — RSI 45, needs ≤35 or ≥65 for any tier/);
  assert.match(quiet, /10 points from a Frequent CALL trigger \(≤35\) · 20 from a Frequent PUT \(≥65\)/);
  assert.match(quiet, /Volatility gate/);
  assert.match(quiet, /fails — ATR14\/ATR60 needs (&gt;|>) 1\.2/);
  assert.match(quiet, /Strong needs 25 or below/, 'gauge draws the three tiers');
  assert.match(quiet, /10\.1 counted predictions a trading day/);
  assert.match(quiet, /Feed health today \(UTC\): 2 boundaries checked/);
  assert.match(quiet, /54\.9%/);
  assert.match(quiet, /54\.6%/);
  assert.match(quiet, /below break-even/);
  // The old window appears once, as explained context in the details.
  assert.ok((quiet.match(/below break-even/g) || []).length >= 6, 'every tier labelled below break-even');
  assert.match(quiet, /Tier 3 Frequent/);
  assert.match(quiet, /Recent boundary checks/);
  assert.match(quiet, /13:55/, 'the previous boundary is in the list');
  // The countdown targets the verdict (14:05 + 50s), not the boundary.
  assert.match(quiet, /Next check <strong>14:05 WAT<\/strong>/);
  assert.match(quiet, /in <strong>3:35<\/strong>/);
  assert.doesNotMatch(quiet, /NaN|undefined/);

  // The gap: boundary reached, candle not yet published. The old verdict
  // stays labelled as the old verdict.
  const gapAt = (B + 300) * 1000 + 10000;
  const gap = render(await read(pool, gapAt), gapAt);
  assert.match(gap, /Boundary <strong>14:05 WAT<\/strong> reached/);
  assert.match(gap, /in <strong>0:25<\/strong>/);
  assert.match(gap, /cards below still show the 14:00 WAT verdict/);
  const checkingAt = (B + 300) * 1000 + 60000;
  assert.match(render(await read(pool, checkingAt), checkingAt),
    /Checking the 14:05 WAT boundary now…/);
  const overdueAt = (B + 300) * 1000 + 4 * 60000;
  const overdue = render(await read(pool, overdueAt), overdueAt);
  assert.match(overdue, /14:05 WAT verdict hasn(?:'|&#x27;)t landed/);
  assert.match(overdue, /Next check <strong>14:10 WAT<\/strong>/);

  // Stretched RSI, quiet volatility: the headline names the gate that failed.
  const gated = fakePool();
  await boundaryRun(gated, B, { gbp: series({ step: 0.00008 }) });
  assert.match(render(await read(gated, B * 1000 + 60000), B * 1000 + 60000),
    /No trade — RSI 24 is stretched, but volatility 0\.831 needs (&gt;|>) 1\.2/);

  // A live signal counts down its expiry; minutes later the same card says
  // expired rather than leaving a CALL standing as if it were open.
  const firing = fakePool();
  await boundaryRun(firing, B, { gbp: series() });
  const live = render(await read(firing, B * 1000 + 40000), B * 1000 + 40000);
  assert.match(live, /CALL ⬆ — RSI 3/);
  // Sessions are internal intelligence only (Franklin): never displayed.
  assert.doesNotMatch(live, /prime session tier|standard session tier|By session/);
  assert.match(live, /4:20 left/);
  assert.match(live, /in Strong CALL territory/);
  assert.match(live, /passes — ATR14\/ATR60/);
  const expired = render(await read(firing, B * 1000 + 360000), B * 1000 + 360000);
  assert.match(expired, /CALL · expired/);
  assert.match(expired, /not a trade still open/);

  // Stale while open, and closed with Friday's readings: age on the data,
  // never an empty card.
  const staleAt = B * 1000 + 40 * 60000;
  const stale = render(await read(pool, staleAt), staleAt);
  assert.match(stale, /Last readings: 14:00 WAT, 40 minutes ago/);
  assert.match(stale, /LAST: NO TRADE/);
  assert.match(stale, /RSI 45/);
  const friday = fakePool();
  const F = Date.parse('2026-12-18T21:55:00Z') / 1000;
  await boundaryRun(friday, F);
  const satAt = Date.parse('2026-12-19T12:00:00Z');
  const closed = render(await read(friday, satAt), satAt);
  assert.match(closed, /Market closed/);
  assert.match(closed, /Last readings: 18 Dec, 22:55 WAT, 14h 5m ago/);
  assert.match(closed, /nothing here poses as a live price/);
  assert.match(closed, /No trade — RSI 45/);
  assert.doesNotMatch(closed, /Next check/, 'no boundary countdown on a Saturday');

  // Before the first landed boundary the list is honest about being empty.
  const empty = render(await read(fakePool(), B * 1000 + 120000), B * 1000 + 120000);
  assert.match(empty, /No boundary checks in this list yet/);
  assert.match(empty, /WAITING FOR FIRST CHECK/);
  assert.doesNotMatch(empty, /NaN|undefined/);
});

// --- Feed fix + session intelligence (2026-12-22) ------------------------
// Root causes measured, not guessed: Twelve Data's latency tail runs past
// 35s (first-seen 16.8–39.8s, 1 in 9 unpublished at +35s), and scheduler
// pings 16–60s late used to silence forex with crypto's cutoff. Sessions
// are internal decision intelligence: prime tiering, GBP/USD New York
// suppression, no session display.

test('an unpublished candle gets one bounded retry at +50s and recovers', async () => {
  const pool = fakePool();
  let clock = B * 1000 + 8000; const fetchedAt = [];
  const full = series(), missing = series().slice(0, -1); // boundary candle absent
  const counts = {};
  const result = await runForexShadow(pool, {
    fetcher: async url => { fetchedAt.push(clock);
      const symbol = decodeURIComponent(url.match(/symbol=([^&]+)/)[1]);
      counts[symbol] = (counts[symbol] || 0) + 1;
      const candles = symbol === 'GBP/USD'
        ? (counts[symbol] === 1 ? missing : full)
        : series({ base: 156.2, step: 0.00001 });
      return ok(tdPayload(candles, symbol)); },
    now: () => clock, sleep: async ms => { clock += ms; },
    target: B * 1000, apiKey: 'k' });
  assert.deepEqual(fetchedAt, [B * 1000 + 35000, B * 1000 + 35000, B * 1000 + 35000, B * 1000 + 50000],
    'first poll +35s all active pairs, retry +50s only the unpublished pair');
  const gbp = result.assets.find(a => a.pair === 'GBP/USD');
  assert.equal(gbp.attempts, 2);
  assert.equal(gbp.latePoll, true);
  assert.ok(gbp.signal, 'recovered candle still signals');
  assert.equal(result.stored.length, 1);
  assert.deepEqual(result.feedHealth, { dayUtc: '2026-12-21',
    boundariesChecked: 1, pairChecks: 3, unpublished: 1, retried: 1,
    recovered: 1, timeouts: 0, errors: 0, missedBoundaries: 0,
    recoveredBoundaries: 0, lastMissAt: null });
  const page = await readForexState(pool, { now: () => B * 1000 + 90000, apiKey: 'k' });
  assert.equal(page.feedHealth.recovered, 1);
  const verdict = page.verdictHistory[0].pairs.find(v => v.pair === 'GBP/USD');
  assert.equal(verdict.attempts, 2);
  assert.equal(verdict.latePoll, true);
  assert.equal(verdict.pollDelaySeconds, 50);
  assert.equal(verdict.latestCandleCloseAt, new Date(B * 1000).toISOString());
});

test('the retry cap is hard, persisted, and shared across pairs', async () => {
  const missingFeed = counter => async url => { counter.calls++;
    const symbol = decodeURIComponent(url.match(/symbol=([^&]+)/)[1]);
    return ok(tdPayload((symbol === 'GBP/USD' ? series()
      : series({ base: 156.2 })).slice(0, -1), symbol)); };
  // Cap already spent today: no retry credits, verdict still lands.
  const spent = fakePool();
  spent.state.summary = JSON.stringify({ boundaryAt: new Date((B - 300) * 1000).toISOString(),
    assets: [], verdictHistory: [],
    feedHealth: { ...emptyFeedHealth('2026-12-21'), retried: FOREX_RETRY_DAILY_CAP } });
  const counter = { calls: 0 };
  const capped = await runForexShadow(spent, { sleep: async () => {},
    fetcher: missingFeed(counter), now: () => B * 1000 + 50000,
    target: B * 1000, apiKey: 'k' });
  assert.equal(counter.calls, 3, 'no retry past the cap');
  assert.equal(capped.feedHealth.retried, FOREX_RETRY_DAILY_CAP);
  assert.equal(capped.feedHealth.unpublished, 3);
  assert.equal(capped.feedHealth.lastMissAt, new Date(B * 1000).toISOString());
  assert.ok(capped.assets.every(a => /hasn't been published/.test(a.reason)));
  // One credit left, both pairs unpublished: exactly one retry.
  const nearly = fakePool();
  nearly.state.summary = JSON.stringify({ boundaryAt: new Date((B - 300) * 1000).toISOString(),
    assets: [], verdictHistory: [],
    feedHealth: { ...emptyFeedHealth('2026-12-21'), retried: FOREX_RETRY_DAILY_CAP - 1 } });
  const counter2 = { calls: 0 };
  const one = await runForexShadow(nearly, { sleep: async () => {},
    fetcher: missingFeed(counter2), now: () => B * 1000 + 50000,
    target: B * 1000, apiKey: 'k' });
  assert.equal(counter2.calls, 4, 'three polls plus exactly one retry');
  assert.equal(one.feedHealth.retried, FOREX_RETRY_DAILY_CAP);
  // Credit math: 576 (two full-day pairs) + 108 (EUR/GBP window)
  // + 70 retry cap = 754 < 800 free credits.
  assert.ok(576 + 108 + FOREX_RETRY_DAILY_CAP < 800);
});

test('feed health resets on the UTC day and merges like the verdict history', () => {
  const before = { ...emptyFeedHealth('2026-12-21'), boundariesChecked: 200,
    retried: 70, lastMissAt: '2026-12-21T20:00:00.000Z' };
  const next = mergeFeedHealth(before, '2026-12-22T00:00:00.000Z',
    { boundariesChecked: 1, pairChecks: 2, unpublished: 1, retried: 1, recovered: 1 });
  assert.deepEqual(next, { dayUtc: '2026-12-22', boundariesChecked: 1,
    pairChecks: 2, unpublished: 1, retried: 1, recovered: 1, timeouts: 0,
    errors: 0, missedBoundaries: 0, recoveredBoundaries: 0,
    lastMissAt: null });
  const same = mergeFeedHealth(next, '2026-12-22T00:05:00.000Z',
    { boundariesChecked: 1, pairChecks: 2, timeouts: 1, missed: true });
  assert.equal(same.boundariesChecked, 2);
  assert.equal(same.timeouts, 1);
  assert.equal(same.lastMissAt, '2026-12-22T00:05:00.000Z');
});

test('a late ping polls immediately, and a checked boundary never double-runs', async () => {
  const pool = fakePool(); const counter = { calls: 0 };
  // Ping lands 55s after the boundary: past crypto's cutoff, past the
  // +50s poll mark — forex polls now, not at the next boundary.
  const late = await boundaryRun(pool, B, { counter, now: B * 1000 + 55000,
    gbp: series() });
  assert.equal(counter.calls, 3);
  assert.equal(late.pollDelaySeconds, 55);
  assert.equal(late.stored.length, 2);
  // Same boundary again (schedule + late ping): stored summary, zero calls.
  const again = await boundaryRun(pool, B, { counter, now: B * 1000 + 58000,
    gbp: series() });
  assert.equal(counter.calls, 3, 'dedupe spends no credits');
  assert.equal(again.deduped, true);
  assert.equal(again.stored.length, 0);
  assert.equal(again.feedHealth.boundariesChecked, 1);
});

test('sessions are DST-correct local hours, overlap differs summer vs winter', () => {
  const at = s => forexSessions(Date.parse(s));
  // Winter: London 08–17 GMT, New York 08–17 EST (13–22 UTC).
  assert.deepEqual(at('2026-12-21T13:00:00Z').active, ['london', 'new-york']);
  assert.equal(at('2026-12-21T13:00:00Z').primary, 'overlap');
  assert.equal(at('2026-12-21T12:55:00Z').primary, 'london');
  // Summer: London 08–17 BST (07–16 UTC), New York 08–17 EDT (12–21 UTC),
  // so the overlap starts an hour earlier in UTC and ends an hour earlier.
  assert.equal(at('2026-07-01T12:00:00Z').primary, 'overlap');
  assert.equal(at('2026-07-01T16:00:00Z').primary, 'new-york');
  assert.equal(at('2026-12-21T16:00:00Z').primary, 'overlap');
  // US DST 2026: springs forward 8 March, falls back 1 November.
  assert.ok(!at('2026-03-06T12:30:00Z').active.includes('new-york')); // 07:30 EST
  assert.ok(at('2026-03-09T12:30:00Z').active.includes('new-york'));  // 08:30 EDT
  assert.ok(at('2026-10-30T12:30:00Z').active.includes('new-york'));  // 08:30 EDT
  assert.ok(!at('2026-11-02T12:30:00Z').active.includes('new-york')); // 07:30 EST
  // UK DST 2026: BST from 29 March to 25 October.
  assert.ok(!at('2026-03-27T07:30:00Z').active.includes('london'));   // 07:30 GMT
  assert.ok(at('2026-03-30T07:30:00Z').active.includes('london'));    // 08:30 BST
  assert.ok(at('2026-10-23T07:30:00Z').active.includes('london'));    // 08:30 BST
  assert.ok(!at('2026-10-26T07:30:00Z').active.includes('london'));   // 07:30 GMT
  // Sydney DST ends 5 April, starts 4 October (southern hemisphere).
  assert.ok(at('2026-04-02T21:30:00Z').active.includes('sydney'));    // 08:30 AEDT
  assert.ok(!at('2026-04-06T21:30:00Z').active.includes('sydney'));   // 07:30 AEST
  assert.ok(!at('2026-10-01T21:30:00Z').active.includes('sydney'));   // 07:30 AEST
  assert.ok(at('2026-10-05T21:30:00Z').active.includes('sydney'));    // 08:30 AEDT
  // Tokyo never moves: 09–18 JST is 00–09 UTC all year.
  assert.ok(at('2026-07-01T00:00:00Z').active.includes('tokyo'));
  assert.ok(!at('2026-07-01T09:00:00Z').active.includes('tokyo'));
  const open = at('2026-12-21T08:00:00Z');
  assert.ok(open.openEvent.includes('london'));
  assert.equal(open.minutesSinceOpen.london, 0);
  assert.ok(open.overlaps.includes('tokyo+london'));
});

test('prime tier is home-matched or overlap; GBP/USD New York is suppressed', () => {
  const at = s => forexSessions(Date.parse(s));
  // GBP home (London), JPY home (Tokyo), overlap primes both.
  assert.equal(sessionTierFor('GBP/USD', at('2026-12-21T10:00:00Z')), 'prime');
  assert.equal(sessionTierFor('USD/JPY', at('2026-12-21T03:00:00Z')), 'prime');
  assert.equal(sessionTierFor('USD/JPY', at('2026-12-21T14:00:00Z')), 'prime');
  assert.equal(sessionTierFor('GBP/USD', at('2026-12-21T03:00:00Z')), 'standard');
  assert.equal(sessionTierFor('USD/JPY', at('2026-12-21T10:00:00Z')), 'standard');
  assert.equal(isSuppressedCell('GBP/USD', at('2026-12-21T19:00:00Z')), true);
  assert.equal(isSuppressedCell('GBP/USD', at('2026-12-21T14:00:00Z')), false);
  assert.equal(isSuppressedCell('USD/JPY', at('2026-12-21T19:00:00Z')), false);

  // End to end: a Strong GBP/USD at 19:00 UTC is explained, not stored.
  const NY = Date.parse('2026-12-21T19:00:00Z') / 1000;
  const suppressed = evaluateForex(GBP, series({ end: NY }), NY);
  assert.equal(suppressed.signal, null);
  assert.equal(suppressed.suppressed, true);
  assert.equal(suppressed.suppressedDirection, 'CALL');
  assert.match(suppressed.reason, /SUPPRESSED/);
  assert.match(suppressed.reason, /36\.4% at Strong, 50\.0% at Standard and 44\.5% at Frequent/);
  // Prime is internal intelligence: stored on the signal, never in the
  // displayed reasons (Franklin: sessions are never displayed).
  const prime = evaluateForex(GBP, series(), B);
  assert.equal(prime.signal.sessionTier, 'prime');
  assert.deepEqual(prime.signal.sessions, ['london', 'new-york']);
  assert.doesNotMatch(prime.signal.reasons.join(' '), /prime|session/i);
  assert.match(prime.signal.reasons.join(' '), /never displayed/);
  assert.equal(prime.signal.confidencePercent, 54.9, 'pair-and-tier label stays the headline');
});

test('suppressed signals are never stored or counted; tier records split', async () => {
  const pool = fakePool();
  const NY = Date.parse('2026-12-21T19:00:00Z') / 1000;
  const result = await boundaryRun(pool, NY, { gbp: series({ end: NY }) });
  assert.equal(result.stored.length, 0);
  assert.equal(pool.state.signals.length, 0);
  const page = await readForexState(pool, { now: () => NY * 1000 + 60000, apiKey: 'k' });
  assert.equal(page.pairs[0].suppressed, true);
  assert.match(page.pairs[0].reason, /SUPPRESSED/);
  assert.equal(page.verdictHistory[0].pairs[0].suppressed, true);
  assert.equal(page.record.n, 0);
  assert.equal(page.promotion.settled, 0);

  // Forward records by tier and primary session; pre-tier rows stay honest.
  const settled = fakePool();
  const row = (id, tier, session, result) => ({ id, asset: 'GBP/USD',
    direction: 'CALL', entry_price: 1.34, exit_price: 1.341, reasons: '[]',
    window_start: new Date((B - id * 3600) * 1000),
    expires_at: new Date((B - id * 3600 + 60) * 1000), result, rsi: 20,
    vol_ratio: 1.6, regime: 'range', session, session_tier: tier,
    sessions: '["london"]', rollover: 0, measured_win_rate: 52.0, measured_n: 686 });
  settled.state.signals.push(row(1, 'prime', 'overlap', 'won'),
    row(2, 'prime', 'london', 'lost'), row(3, 'standard', 'tokyo', 'won'),
    row(4, null, 'asian', 'lost'));
  const split = await readForexState(settled, { now: () => B * 1000, apiKey: 'k' });
  assert.equal(split.bySessionTier, undefined, 'session tiers never displayed');
  assert.equal(split.bySession, undefined);
  assert.deepEqual(split.history, [], 'non delivered rows stay out of Telegram history');
  assert.equal(split.telegramHistoryCount, 0);
});

test('migration adds columns and the setup unique key once, idempotently', async () => {
  // A production-shaped catalog: old columns, old unique key.
  const catalog = { columns: ['id', 'asset', 'direction', 'entry_price',
      'reasons', 'window_start', 'created_at', 'expires_at', 'exit_price',
      'result', 'rsi', 'vol_ratio', 'regime', 'regime_direction', 'session',
      'rollover', 'measured_win_rate', 'measured_n'],
    indexes: [{ name: 'PRIMARY', nonUnique: 0, cols: 'id' },
      { name: 'asset', nonUnique: 0, cols: 'asset,window_start' },
      { name: 'created', nonUnique: 1, cols: 'created_at' }],
    alters: [] };
  const pool = {
    async query(sql) { catalog.alters.push(sql);
      const add = sql.match(/ADD COLUMN (\w+)/);
      if (add) catalog.columns.push(add[1]);
      const drop = sql.match(/DROP INDEX `([^`]+)`/);
      if (drop) catalog.indexes = catalog.indexes.filter(i => i.name !== drop[1]);
      if (sql.includes('ADD UNIQUE KEY'))
        catalog.indexes.push({ name: 'uniq_forex_asset_window_setup',
          nonUnique: 0, cols: 'asset,window_start,setup' });
      return [[]]; },
    async execute(sql) {
      if (sql.includes('information_schema.COLUMNS'))
        return [catalog.columns.map(name => ({ name }))];
      if (sql.includes('information_schema.STATISTICS'))
        return [catalog.indexes];
      return [{ affectedRows: 1 }]; } };
  await migrateForexTables(pool);
  assert.ok(catalog.columns.includes('setup'));
  assert.ok(catalog.columns.includes('sessions'));
  assert.ok(catalog.columns.includes('session_tier'));
  assert.ok(catalog.indexes.some(i => i.cols === 'asset,window_start,setup'));
  assert.ok(!catalog.indexes.some(i => i.cols === 'asset,window_start'));
  const firstAlters = catalog.alters.length;
  assert.ok(firstAlters >= 5);
  await migrateForexTables(pool);
  assert.equal(catalog.alters.length, firstAlters, 'second run alters nothing');
});

test('the page shows suppression and feed health, with no session showcase', async t => {
  const { createElement } = await import('react');
  const { renderToStaticMarkup } = await import('react-dom/server');
  const { createServer } = await import('vite');
  const vite = await createServer({ server: { middlewareMode: true, hmr: false, ws: false, watch: null } });
  t.after(() => vite.close());
  const { ForexSection } = await vite.ssrLoadModule('/src/BinaryTrader.jsx');
  const pool = fakePool();
  const NY = Date.parse('2026-12-21T19:00:00Z') / 1000;
  await boundaryRun(pool, NY, { gbp: series({ end: NY }) });
  const page = await readForexState(pool, { now: () => NY * 1000 + 120000, apiKey: 'k' });
  const html = renderToStaticMarkup(createElement(ForexSection,
    { forex: page, now: NY * 1000 + 120000 }));
  assert.match(html, /Suppressed — Strong CALL not counted/);
  assert.match(html, /36\.4% at Strong/);
  assert.match(html, /Feed health today \(UTC\): 1 boundaries checked/);
  assert.match(html, /0 of 70 retry credits used/);
  assert.match(html, /no boundaries missed/);
  assert.doesNotMatch(html, /New York session now|London session now|By session \(shadow\)/);
  assert.doesNotMatch(html, /NaN|undefined/);
});

// --- Dropped background verdict recovery (2026-12-22) --------------------
// The 05:30 UTC verdict never landed: 05:25 and 05:35 did, no error was
// logged, and feed health counted only checks that ran, so the hole was
// invisible in the counters. Background execution is not a guarantee, so
// a missing verdict is recovered from the candle series and counted.

test('a dropped boundary is gap-filled from the next fetch, counted honestly', async () => {
  const pool = fakePool();
  await boundaryRun(pool, B - 600);            // 12:50 verdict lands
  // 12:55's background check is dropped; 13:00 runs normally and must
  // fill the hole from the same series, at no extra credit cost.
  const counter = { calls: 0 };
  const result = await boundaryRun(pool, B, { counter, gbp: series() });
  assert.equal(counter.calls, 3, 'gap-fill spends no extra credits');
  const boundaries = result.verdictHistory.map(v => v.boundaryAt);
  assert.ok(boundaries.includes(new Date((B - 300) * 1000).toISOString()),
    'the dropped 12:55 verdict is in history');
  const filled = result.verdictHistory
    .find(v => v.boundaryAt === new Date((B - 300) * 1000).toISOString());
  assert.equal(filled.recovered, true);
  assert.equal(result.feedHealth.missedBoundaries, 1);
  assert.equal(result.feedHealth.recoveredBoundaries, 1);
  assert.equal(result.feedHealth.boundariesChecked, 3);
});

test('a recovery run for a dropped boundary lands it, labelled', async () => {
  const pool = fakePool();
  await boundaryRun(pool, B - 300);            // 12:55 lands
  // 13:00 dropped; a mid-minute cycle at +3min asks again.
  const counter = { calls: 0 };
  const recovered = await boundaryRun(pool, B,
    { counter, gbp: series(), now: B * 1000 + 180000 });
  assert.equal(counter.calls, 3);
  assert.equal(recovered.recovered, true);
  assert.equal(recovered.feedHealth.missedBoundaries, 1);
  assert.equal(recovered.feedHealth.recoveredBoundaries, 1);
  assert.ok(recovered.stored.length >= 1, 'recovered Strong still stores');
  assert.equal(recovered.stored[0].recovered, true);
  // Asking again dedupes from history with zero credits.
  const again = await boundaryRun(pool, B,
    { counter, gbp: series(), now: B * 1000 + 240000 });
  assert.equal(counter.calls, 3, 'recovery dedupe spends no credits');
  assert.equal(again.deduped, true);
});

test('a recovery never regresses a newer headline verdict', async () => {
  const pool = fakePool();
  await boundaryRun(pool, B);                  // 13:00 lands first
  // Then the dropped 12:55 recovery arrives late. It fills history and
  // health, but the page headline stays on 13:00.
  const late = await boundaryRun(pool, B - 300,
    { gbp: series({ end: B - 300 }), now: B * 1000 + 180000 });
  assert.equal(late.boundaryAt, new Date(B * 1000).toISOString());
  assert.ok(late.verdictHistory
    .some(v => v.boundaryAt === new Date((B - 300) * 1000).toISOString()));
  assert.equal(late.feedHealth.missedBoundaries, 1);
  assert.equal(late.feedHealth.recoveredBoundaries, 1);
});

// --- Telegram delivery + frequency (2026-12-29) ---------------------------
// Franklin approved delivery overriding the promotion bar, and ordered
// more frequent forex predictions. EUR/GBP joins in its home-market
// hours only; delivery is age-capped and protection-aware.

test('EUR/GBP is polled only inside its home-market window', async () => {
  const symbols = []; let endAt = B;
  const fetcher = async url => {
    const symbol = decodeURIComponent(url.match(/symbol=([^&]+)/)[1]);
    symbols.push(symbol);
    return ok(tdPayload(series({ end: endAt, step: 0.00001 }), symbol));
  };
  // 03:00 UTC: outside the window — two polls, no EUR/GBP credit spent.
  const night = Date.parse('2026-12-21T03:00:00Z') / 1000; endAt = night;
  await runForexShadow(fakePool(), { sleep: async () => {}, fetcher,
    now: () => night * 1000 + 36000, target: night * 1000, apiKey: 'k' });
  assert.deepEqual(symbols.sort(), ['GBP/USD', 'USD/JPY']);
  symbols.length = 0; endAt = B;
  await runForexShadow(fakePool(), { sleep: async () => {}, fetcher,
    now: () => B * 1000 + 36000, target: B * 1000, apiKey: 'k' });
  assert.deepEqual(symbols.sort(), ['EUR/GBP', 'GBP/USD', 'USD/JPY']);
});

test('fresh signals deliver; stale ones shadow-log with the reason', async () => {
  const sent = [];
  const deliver = async signal => { sent.push(signal);
    return { sent: 1, attempted: 1 }; };
  const pool = fakePool();
  const fresh = await runForexShadow(pool, { sleep: async () => {}, deliver,
    fetcher: feedFor(series(), series({ base: 156.2, step: 0.00001 })),
    now: () => B * 1000 + 36000, target: B * 1000, apiKey: 'k' });
  assert.ok(sent.length >= 1, 'fresh GBP/USD signal reached the delivery channel');
  assert.ok(sent.every(s => s.pair === 'GBP/USD'), 'only GBP/USD can deliver');
  assert.ok(fresh.stored.filter(s => s.pair === 'GBP/USD').every(s => s.delivered && s.telegramSent === 1));
  assert.ok(fresh.stored.filter(s => s.pair !== 'GBP/USD').every(s => s.shadow && /shadow/.test(s.deliveryNote)));
  assert.ok(pool.state.signals.filter(r => r.asset === 'GBP/USD').every(r => r.delivered === 1));
  assert.ok(pool.state.signals.filter(r => r.asset !== 'GBP/USD').every(r => r.delivered === 0));
  assert.ok(sent.every(s => s.ageSeconds <= 45));

  sent.length = 0;
  const stalePool = fakePool();
  const stale = await runForexShadow(stalePool, { sleep: async () => {},
    deliver, fetcher: feedFor(series(), series({ base: 156.2, step: 0.00001 })),
    now: () => B * 1000 + 120000, target: B * 1000, apiKey: 'k' });
  assert.equal(sent.length, 0, 'a 120s-old signal is never sent');
  assert.ok(stale.stored.filter(s => s.pair === 'GBP/USD').every(s => s.shadow && /stale at send time/.test(s.deliveryNote)));
  assert.ok(stale.stored.filter(s => s.pair !== 'GBP/USD').every(s => s.shadow && /shadow/.test(s.deliveryNote)));
});

test('switch off means no Telegram; protection means Strong only, one per boundary', async () => {
  const off = await runForexShadow(fakePool(), { sleep: async () => {},
    deliver: async () => ({ sent: 0, attempted: 0 }),
    fetcher: feedFor(series(), series({ base: 156.2, step: 0.00001 })),
    now: () => B * 1000 + 36000, target: B * 1000, apiKey: 'k' });
  assert.ok(off.stored.filter(s => s.pair === 'GBP/USD').every(s => s.shadow && /switch off/.test(s.deliveryNote)));
  assert.ok(off.stored.filter(s => s.pair !== 'GBP/USD').every(s => s.shadow && /shadow/.test(s.deliveryNote)));

  const sent = [];
  const guarded = await runForexShadow(fakePool(), { sleep: async () => {},
    deliver: async signal => { sent.push(signal); return { sent: 1, attempted: 1 }; },
    protection: { mode: 'protection', cooldownCombos: [],
      alreadyDeliveredThisBoundary: 0 },
    fetcher: feedFor(series(), series({ base: 156.2, step: 0.00001 })),
    now: () => B * 1000 + 36000, target: B * 1000, apiKey: 'k' });
  assert.equal(sent.length, 1, 'at most one delivered per boundary in protection');
  assert.equal(guarded.stored.filter(s => s.delivered).length, 1);
  assert.ok(guarded.stored.filter(s => !s.delivered)
    .every(s => /one delivered signal per boundary|shadow/.test(s.deliveryNote)));
});

test('gap fill recovers more than six dropped boundaries', async () => {
  const pool = fakePool();
  await boundaryRun(pool, B - 3000);           // 12:10 lands
  const result = await boundaryRun(pool, B);   // nine boundaries dropped
  assert.equal(result.feedHealth.missedBoundaries, 9);
  assert.equal(result.feedHealth.recoveredBoundaries, 9,
    'the old cap of six dropped the oldest holes forever');
});

test('the forex Telegram line is short, labelled and session-free', async () => {
  const { formatForexSignalMessage } = await import('./telegram.js');
  const text = formatForexSignalMessage({ pair: 'GBP/USD', direction: 'CALL',
    tier: 3, tierName: 'Frequent', rsi: 33, price: 1.3399, ageSeconds: 38,
    measured: { winRate: 54.4, n: 975, holdout: 54.0 }, belowBreakEven: true });
  assert.match(text, /GBP\/USD CALL/);
  assert.match(text, /Tier 3 Frequent · RSI feature 33 · 1 minute reading · 5 minute expiry/);
  assert.match(text, /below the 55\.6% break-even/);
  assert.match(text, /Enter within ~15 seconds or skip it/);
  assert.doesNotMatch(text, /session|london|overlap/i);
});

test('only delivered GBP/USD losses count in the two-loss chain', async () => {
  const { loadAdaptationState } = await import('./binary-trader.js');
  const fxRow = (id, asset, direction, atMin) => ({ id, asset, direction,
    result: 'lost', setup: 'forex-fade-1m-strong', rsi: 20, vol_ratio: 1.5,
    window_start: new Date(B * 1000 + atMin * 60000),
    expires_at: new Date(B * 1000 + (atMin + 1) * 60000),
    entry_price: 1.34, exit_price: 1.33, delivered: 1, rollover: 0, entry_delay_seconds: 38 });
  const pool = { async execute(sql) {
    if (sql.includes('binary_forex_signals'))
      return [[fxRow(1, 'GBP/USD', 'CALL', 0), fxRow(2, 'EUR/GBP', 'PUT', 5), fxRow(3, 'USD/JPY', 'PUT', 10), fxRow(4, 'GBP/USD', 'PUT', 15)]];
    return [[]];
  } };
  const { state, delivered } = await loadAdaptationState(pool, B * 1000 + 3600000);
  assert.equal(state.mode, 'protection');
  assert.deepEqual(state.cooldownCombos.sort(), ['GBP/USD|CALL', 'GBP/USD|PUT']);
  assert.equal(delivered.length, 2, 'shadow pair history cannot affect GBP/USD protection');
  assert.ok(delivered.every(r => String(r.id).startsWith('fx-')));
});

test('protection refresh after settlement gates the same boundary', async () => {
  // Regression 2026-12-29: GBP/USD Standard PUT delivered losses at
  // 08:15Z and 08:20Z; the 08:20 loss settled inside the 08:25 forex
  // run, but delivery judged the pre-settlement snapshot (normal), so
  // a Frequent and a second signal delivered in what should already
  // have been protection. The refresh must win over the snapshot.
  const sent = [];
  const result = await runForexShadow(fakePool(), { sleep: async () => {},
    deliver: async signal => { sent.push(signal); return { sent: 1, attempted: 1 }; },
    protection: { mode: 'normal', cooldownCombos: [],
      alreadyDeliveredThisBoundary: 0 },
    refreshProtection: async () => ({ mode: 'protection',
      cooldownCombos: ['GBP/USD|PUT'] }),
    fetcher: feedFor(series(), series({ base: 156.2, step: 0.00001 })),
    now: () => B * 1000 + 36000, target: B * 1000, apiKey: 'k' });
  assert.ok(sent.length <= 1,
    'at most one delivered once refreshed protection is active');
  assert.ok(result.stored.filter(s => !s.delivered)
    .every(s => /two-loss protection|cooled down|one delivered signal|shadow/.test(s.deliveryNote)),
    'blocked signals say protection shadow-logged them');
});

test('protection is per market so crypto losses never silence forex', async () => {
  const { loadAdaptationState } = await import('./binary-trader.js');
  const row = (id, asset, setup, atMin) => ({ id, asset, direction: 'CALL',
    result: 'lost', setup, tier: 2, rsi: 28, vol_ratio: 1.5,
    window_start: new Date(B * 1000 + atMin * 60000),
    expires_at: new Date(B * 1000 + (atMin + 1) * 60000),
    entry_price: 100, exit_price: 99, delivered: 1, rollover: 0, entry_delay_seconds: 8 });
  const pool = { async execute(sql) {
    if (sql.includes('binary_forex_signals'))
      return [[row(9, 'GBP/USD', 'forex-fade-1m-t2', 10)]];
    return [[row(1, 'BTC/USD', 'fade-1m-t1', 0),
      row(2, 'ETH/USD', 'fade-1m-t2', 5)]];
  } };
  const { states } = await loadAdaptationState(pool, B * 1000 + 3600000);
  assert.equal(states.crypto, undefined, 'crypto state is not read');
  assert.equal(states.forex.mode, 'normal',
    'crypto protection must not silence forex weaker tiers');
  assert.equal(states.forex.consecutiveDeliveredLosses, 1);
});


test('Telegram history contains only trades actually sent to Telegram', async () => {
  const pool = fakePool();
  const base = { direction: 'CALL', entry_price: '1.27000', exit_price: '1.27100',
    rsi: 24, setup: 'forex-fade-1m-t1', rollover: 0,
    measured_win_rate: '54.9', measured_n: 579 };
  pool.state.signals.push(
    { ...base, asset: 'GBP/USD', window_start: new Date('2026-12-31T08:05:00Z'),
      expires_at: new Date('2026-12-31T08:10:00Z'), result: 'lost',
      delivered: 1, telegram_sent: 1, delivery_age_seconds: 36,
      telegram_delivered_at: new Date('2026-12-31T08:05:36Z') },
    { ...base, asset: 'USD/JPY', direction: 'PUT', setup: 'forex-fade-1m-t2',
      window_start: new Date('2026-12-29T08:20:00Z'),
      expires_at: new Date('2026-12-29T08:21:00Z'), result: 'won',
      delivered: 1, telegram_sent: 1, delivery_age_seconds: 37,
      telegram_delivered_at: null },
    { ...base, asset: 'GBP/USD', window_start: new Date('2026-12-31T08:25:00Z'),
      expires_at: new Date('2026-12-31T08:30:00Z'), result: 'won',
      delivered: 0, telegram_sent: 0, delivery_age_seconds: 36,
      delivery_note: 'shadow-logged during two-loss protection' },
    { ...base, asset: 'EUR/GBP', window_start: new Date('2026-12-31T08:30:00Z'),
      expires_at: new Date('2026-12-31T08:35:00Z'), result: 'won',
      delivered: 0, telegram_sent: 0, delivery_age_seconds: 36,
      delivery_note: 'shadow specialist' },
    { ...base, asset: 'GBP/USD', window_start: new Date('2026-12-31T08:35:00Z'),
      expires_at: new Date('2026-12-31T08:40:00Z'), result: null,
      delivered: 1, telegram_sent: 0, delivery_age_seconds: 36 },
  );
  const page = await readForexState(pool, {
    now: () => Date.parse('2026-12-31T09:00:00Z'), apiKey: 'k' });
  assert.equal(page.telegramHistoryCount, 2);
  assert.equal(page.telegramHistory.length, 2);
  assert.deepEqual(page.history, page.telegramHistory);
  assert.deepEqual(page.telegramHistory.map(h => h.pair), ['GBP/USD', 'USD/JPY']);
  assert.ok(page.telegramHistory.every(h => h.delivered && h.telegramSent > 0));
  assert.equal(page.telegramHistory[0].deliveredAt, '2026-12-31T08:05:36.000Z');
  assert.equal(page.telegramHistory[0].expiryMinutes, 5);
  assert.equal(page.telegramHistory[0].units, -1);
  assert.equal(page.telegramHistory[1].deliveredAt, '2026-12-29T08:20:37.000Z');
  assert.equal(page.telegramHistory[1].units, 0.8);
});

test('Telegram delivered history renders delivered trades only', async t => {
  const { createElement } = await import('react');
  const { renderToStaticMarkup } = await import('react-dom/server');
  const { createServer } = await import('vite');
  const vite = await createServer({ server: { middlewareMode: true, hmr: false, ws: false, watch: null } });
  t.after(() => vite.close());
  const { ForexSection } = await vite.ssrLoadModule('/src/BinaryTrader.jsx');
  const pool = fakePool();
  pool.state.signals.push(
    { asset: 'GBP/USD', direction: 'CALL', entry_price: '1.27000', exit_price: '1.26900',
      window_start: new Date('2026-12-31T08:05:00Z'),
      expires_at: new Date('2026-12-31T08:10:00Z'), result: 'lost', rsi: 16,
      setup: 'forex-fade-1m-t1', rollover: 0, delivered: 1, telegram_sent: 1,
      delivery_age_seconds: 36,
      telegram_delivered_at: new Date('2026-12-31T08:05:36Z'),
      measured_win_rate: '54.9', measured_n: 579 },
    { asset: 'GBP/USD', direction: 'PUT', entry_price: '1.26907', exit_price: '1.26900',
      window_start: new Date('2026-12-31T08:25:00Z'),
      expires_at: new Date('2026-12-31T08:30:00Z'), result: 'won', rsi: 70,
      setup: 'forex-fade-1m-t2', rollover: 0, delivered: 0, telegram_sent: 0,
      delivery_age_seconds: 36, delivery_note: 'protection blocked',
      measured_win_rate: '51.7', measured_n: 632 },
  );
  const forex = await readForexState(pool, {
    now: () => Date.parse('2026-12-31T09:00:00Z'), apiKey: 'k' });
  const html = renderToStaticMarkup(createElement(ForexSection, {
    forex, now: Date.parse('2026-12-31T09:00:00Z') }));
  assert.match(html, /Telegram delivered history/);
  assert.match(html, /1 trades arrived on Telegram/);
  assert.match(html, /Delivered 31 Dec, 09:05 WAT/);
  assert.match(html, /entry 1\.27/);
  assert.match(html, /expiry 31 Dec, 09:10 WAT \(5 min\)/);
  assert.match(html, /sent to Telegram/);
  assert.doesNotMatch(html, /Recent forex signals|Recent shadow signals/);
  assert.equal((html.match(/telegram-history/g) || []).length, 1);
  assert.match(html, /GBP\/USD confirmation shadow lane/);
  assert.match(html, /shadow only, never Telegram/);
  assert.match(html, /RSI is one feature only/);
  assert.doesNotMatch(html, /NaN|undefined/);
});

test('holiday clock: New Year and Christmas close from the evening before', () => {
  const at = s => forexClock(Date.parse(s));
  // New Year 2027: Thursday evening close, Friday holiday, weekend merge.
  assert.equal(at('2026-12-31T21:55:00Z').open, true);
  const newYear = at('2026-12-31T22:00:00Z');
  assert.equal(newYear.open, false);
  assert.equal(newYear.holiday, "New Year's Day");
  assert.equal(newYear.reopensAt, '2027-01-03T22:00:00.000Z');
  assert.equal(at('2027-01-01T12:00:00Z').open, false);
  assert.equal(at('2027-01-03T21:55:00Z').open, false);
  assert.equal(at('2027-01-03T22:00:00Z').open, true);
  // Christmas 2026 falls on Friday: same long closure.
  assert.equal(at('2026-12-24T22:00:00Z').holiday, 'Christmas Day');
  assert.equal(at('2026-12-25T12:00:00Z').reopensAt, '2026-12-27T22:00:00.000Z');
  // Midweek New Year 2026 (Thursday): closed Wed 22:00 to Thu 22:00 UTC.
  assert.equal(at('2025-12-31T22:30:00Z').open, false);
  assert.equal(at('2026-01-01T12:00:00Z').reopensAt, '2026-01-01T22:00:00.000Z');
  // Good Friday 2027: London and CME closed, treated as closed for GBP/USD.
  assert.equal(at('2027-03-26T12:00:00Z').open, false);
  assert.equal(at('2027-03-26T12:00:00Z').holiday, 'Good Friday');
  assert.equal(at('2027-03-26T12:00:00Z').reopensAt, '2027-03-28T22:00:00.000Z');
  // Normal weeks and thin bank holidays stay open.
  assert.equal(at('2027-01-04T12:00:00Z').open, true);
  assert.equal(at('2027-01-18T14:00:00Z').open, true); // MLK Day, thin only
  assert.equal(at('2026-12-31T15:00:00Z').open, true); // New Year Eve daytime
});

test('confirmation shadow lane record: honest comparison, chain and frequency', () => {
  const rows = [
    ['won', 'pullback', '65-79'], ['lost', 'pullback', '50-64'],
    ['lost', 'reversal', '80+'], ['lost', 'pullback', '65-79'],
    ['won', 'reversal', '50-64'],
  ].map(([result, kind, band], i) => ({ result, kind, similarity_band: band,
    direction: 'CALL', score: 70, window_start: new Date(Date.parse('2027-01-04T08:00:00Z') + i * 3600000),
    expires_at: new Date(Date.parse('2027-01-04T08:05:00Z') + i * 3600000) }));
  rows.push({ result: null, kind: 'pullback', similarity_band: '65-79',
    direction: 'PUT', score: 72, window_start: new Date('2027-01-05T08:00:00Z'),
    expires_at: new Date('2027-01-05T08:05:00Z') });
  const lane = confirmationShadowRecord(rows, Date.parse('2027-01-05T09:00:00Z'));
  assert.equal(lane.setup, CONFIRMATION_SHADOW_SETUP);
  assert.equal(lane.record.won, 2);
  assert.equal(lane.record.lost, 3);
  assert.equal(lane.record.winRate, 40);
  assert.equal(lane.profitFactor, 0.533);
  assert.equal(lane.maxLossChain, 3);
  assert.equal(lane.pending, 1);
  assert.equal(lane.promotion.settled, 5);
  assert.equal(lane.promotion.needed, 200);
  assert.match(lane.note, /never.*Telegram|does not gate Telegram/i);
  assert.equal(lane.byKind.pullback.n, 3);
  assert.equal(lane.byBand['65-79'].n, 2);
});

test('confirmation shadow lane is exposed apart from Telegram history', async () => {
  const pool = fakePool();
  pool.state.confirmationShadow.push({ id: 1, asset: 'GBP/USD', direction: 'CALL',
    entry_price: '1.27000', exit_price: '1.27100',
    window_start: new Date('2026-12-31T08:00:00Z'),
    expires_at: new Date('2026-12-31T08:05:00Z'), kind: 'pullback',
    dominant: 'up', score: 80, similarity_band: '80+', invalidation: '1.26500',
    rsi: 52, result: 'won' });
  const page = await readForexState(pool, {
    now: () => Date.parse('2026-12-31T09:00:00Z'), apiKey: 'k' });
  assert.equal(page.confirmationShadow.record.won, 1);
  assert.equal(page.telegramHistoryCount, 0);
  assert.equal(page.deliveredRecord.n, 0);
  assert.equal(page.shadowRecord.n, 0);
});
