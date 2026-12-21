// Forex shadow engine for the Binary Expert Trader (2026-12-21,
// docs/binary-trader-forex-shadow.md). A separate engine with its own
// evidence, because the crypto rule mostly didn't transfer: over 103 days
// of real 1-minute history the pooled Strong tier won 54.8% (holdout
// 52.6%) against a 55.6% break-even at 80% payout, Standard 51.2% and
// Frequent 52.7%. Only GBP/USD Strong (57.6%, n=250) and USD/JPY Strong
// (56.3%, n=355) held above break-even in holdout too. EUR/USD, AUD/USD
// and gold lose, so they aren't here, and forex Standard/Frequent tiers
// don't exist — frequency has to be earned with new evidence, not borrowed
// from crypto.
//
// Promotion criteria, written down before the first signal: forex starts
// in shadow, shown on the trader page with its own measured labels and
// never sent to Telegram. It becomes eligible for a promotion decision
// only after at least 200 settled shadow signals (both pairs, rollover
// excluded, draws excluded from the rate) whose win rate clears the 55.6%
// break-even. Reaching that bar flips nothing by itself; the page shows
// the progress and Franklin decides.
//
// Three safety properties matter as much as the rule. First, forex runs
// after crypto has already stored and sent its signals, with its own short
// timeout, so a slow or dead Twelve Data feed can skip a forex window but
// can never cost a crypto boundary. Second, without TWELVEDATA_API_KEY the
// engine is dark but honest: zero upstream calls, no cycle errors, and the
// page says it's awaiting the data feed. Third, the market clock is real —
// closed Friday 22:00 UTC to Sunday 22:00 UTC with no stale signals and
// no Saturday confidence, and the 22:00–24:00 UTC rollover never produces
// a signal for the record, because spread widening makes bid quotes jump
// and revert in ways an OTC quote won't reproduce. Rollover candidates are
// logged under a pre-registered flag, settled separately, and kept out of
// the forward record and the promotion count.
import { analyzeFade, settleExact, BREAK_EVEN, ASSUMED_PAYOUT } from './binary-analysis.js';

export const FOREX_PAIRS = Object.freeze([
  Object.freeze({ pair: 'GBP/USD', symbol: 'GBP/USD', digits: 5,
    measured: Object.freeze({ winRate: 57.6, n: 250, train: 59.0, holdout: 55.7, units: 9.2, perDay: 2.6 }),
    typicalMovePips: 0.8 }),
  Object.freeze({ pair: 'USD/JPY', symbol: 'USD/JPY', digits: 3,
    measured: Object.freeze({ winRate: 56.3, n: 355, train: 56.4, holdout: 56.3, units: 5.0, perDay: 3.6 }),
    typicalMovePips: 1.3 }),
]);
export const FOREX_SETUP = 'forex-fade-1m-strong';
export const FOREX_PROMOTION_SETTLED = 200;
export const FOREX_FEED_TIMEOUT_MS = 6000;
// What didn't earn a place, kept beside the engine so the page shows the
// exact measured numbers instead of a paraphrase.
export const FOREX_REJECTED = Object.freeze([
  { pair: 'EUR/USD', reason: 'Strong won 52.3% over 266 trades, 48.4% in holdout. The deepest market on earth doesn\'t overshoot the way crypto does.' },
  { pair: 'AUD/USD', reason: 'Strong won 55.9% overall but fell to 52.1% in holdout, so the edge didn\'t survive fresh data.' },
  { pair: 'XAU/USD', reason: 'Gold won 50.6% at Strong and 45.5% in holdout. It doesn\'t ship at any tier.' },
  { pair: 'Standard / Frequent forex', reason: 'Pooled Standard won 51.2% and Frequent 52.7%. USD/JPY Standard at 47.1% was the worst cell in the whole test, so those tiers simply don\'t exist here.' },
]);
export const FOREX_OTC_NOTE = 'A typical 1-minute move on these signals is 0.8 pips for GBP/USD and 1.3 pips for USD/JPY. A Pocket Option or Binomo quote only needs to differ from spot by a fraction of a pip to flip a large share of outcomes, and a generated OTC price may not contain the 5-minute-boundary snapback at all. That quote gap is exactly why forex proves itself in shadow first.';

// --- The market clock -----------------------------------------------------
// All UTC, as backtested. The week closes Friday 22:00 and reopens Sunday
// 22:00; 22:00–24:00 on a trading day is rollover, when spreads widen
// sharply and the backtest's flattering 64.1% isn't trustworthy.
export function forexClock(ms) {
  const d = new Date(ms);
  const day = d.getUTCDay(), hour = d.getUTCHours();
  const closed = day === 6 || (day === 5 && hour >= 22) || (day === 0 && hour < 22);
  if (closed) {
    // Next Sunday 22:00 UTC strictly after ms.
    const open = new Date(d); open.setUTCHours(22, 0, 0, 0);
    open.setUTCDate(open.getUTCDate() + ((7 - day) % 7));
    if (open.getTime() <= ms) open.setUTCDate(open.getUTCDate() + 7);
    return { open: false, rollover: false, session: 'closed',
      sessionLabel: 'Market closed', reopensAt: open.toISOString() };
  }
  const session = hour >= 22 ? 'rollover' : hour < 8 ? 'asian'
    : hour < 13 ? 'london' : hour < 17 ? 'overlap' : 'new-york';
  const labels = { asian: 'Asian session', london: 'London session',
    overlap: 'London/New York overlap', 'new-york': 'New York session',
    rollover: 'Daily rollover' };
  return { open: true, rollover: session === 'rollover', session,
    sessionLabel: labels[session], reopensAt: null };
}

// --- Twelve Data feed -----------------------------------------------------
// Boundary polling only, two pairs, one credit per symbol: 576 of the free
// tier's 800 daily credits on a full trading day, nothing at weekends.
// Settlement needs no extra call because the next boundary's series
// already contains the exit candle; 300 candles cover the 180-candle
// rule window plus anything still pending. The key travels in a header,
// never in a URL that could land in a log.
export async function fetchForexCandles(pair, apiKey, fetcher = fetch,
    { timeoutMs = FOREX_FEED_TIMEOUT_MS } = {}) {
  const url = 'https://api.twelvedata.com/time_series'
    + `?symbol=${encodeURIComponent(pair.symbol)}&interval=1min&outputsize=300`
    + '&timezone=UTC&format=JSON&order=ASC';
  const res = await fetcher(url, { headers: { Accept: 'application/json',
      Authorization: `apikey ${apiKey}`, 'User-Agent': 'Voltron' },
    signal: AbortSignal.timeout(timeoutMs) });
  const body = await res.json().catch(() => null);
  if (!res.ok || body?.status === 'error' || !Array.isArray(body?.values)) {
    // Twelve Data errors carry code/message; keep the code, never the key.
    const code = body?.code ?? res.status;
    throw Object.assign(new Error(`Twelve Data unavailable for ${pair.pair} (${code})`),
      { status: 502, feedCode: code });
  }
  // values[]: { datetime: '2026-12-21 12:35:00', open: '1.34...', ... }
  // Datetime is the candle START in the requested timezone (UTC here), and
  // prices arrive as strings. A row that doesn't parse is dropped rather
  // than guessed at; the shared candle hygiene judges what's left.
  return body.values.map(v => ({
    time: Math.floor(Date.parse(String(v.datetime).replace(' ', 'T') + 'Z') / 1000),
    open: Number(v.open), high: Number(v.high), low: Number(v.low),
    close: Number(v.close),
  })).filter(c => Number.isFinite(c.time)
      && [c.open, c.high, c.low, c.close].every(Number.isFinite))
    .sort((a, b) => a.time - b.time);
}

// Evaluate one pair for one boundary with the shipped candle hygiene and
// ATR gate, then keep only what forex evidence earned: Strong, with this
// pair's own measured label. A Standard/Frequent reading is an honest no
// trade that says why, never a quieter signal.
export function evaluateForex(pair, candles, boundarySec) {
  const { signal, reason, ...base } = analyzeFade(candles, boundarySec);
  const clock = forexClock(boundarySec * 1000);
  const common = { pair: pair.pair, kind: 'forex', digits: pair.digits,
    measured: pair.measured, session: clock.session,
    sessionLabel: clock.sessionLabel, rollover: clock.rollover, ...base };
  if (!signal) {
    // analyzeFade's reasons describe crypto's tiers; restate the two that
    // would mislead here. Candle-hygiene reasons pass through untouched.
    const own = base.rsi != null && /isn't stretched/.test(reason || '')
      ? `NO TRADE — RSI ${base.rsi} isn't stretched enough. Forex only has the Strong tier (RSI ≤25 for a CALL, ≥75 for a PUT), because the looser tiers lost in backtest. Waiting.`
      : base.rsi != null && /volatility isn't expanding/.test(reason || '')
        ? `NO TRADE — RSI ${base.rsi}, but volatility isn't expanding (ATR14/ATR60 = ${base.volRatio ?? '—'}, needs > 1.2). The backtest only earned its rates with that condition, and it removed 78.5% of forex candidates. Waiting.`
        : reason;
    return { ...common, signal: null, reason: own };
  }
  if (signal.tier !== 1)
    return { ...common, signal: null,
      reason: `NO TRADE — RSI ${base.rsi} reaches crypto's Tier ${signal.tier}, but forex has no Tier ${signal.tier}. Pooled Standard won 51.2% and Frequent 52.7% against a 55.6% break-even, so only Strong (RSI ≤25/≥75) signals here. Waiting.` };
  const m = pair.measured;
  return { ...common, reason: null, signal: {
    direction: signal.direction, setup: FOREX_SETUP,
    setupName: 'Forex fade 1-minute · Strong (shadow)',
    tier: 1, tierName: 'Strong', indicator: signal.indicator,
    confidencePercent: m.winRate, measured: m, shadow: true,
    rollover: clock.rollover, session: clock.session,
    sessionLabel: clock.sessionLabel,
    regime: signal.regime, regimeLabel: signal.regimeLabel,
    regimeDirection: signal.regimeDirection,
    reasons: [
      `Strong only (RSI ≤25 CALL / ≥75 PUT): RSI(14) ${base.rsi} into the 5-minute close, with volatility expanding (ATR14/ATR60 = ${base.volRatio} > 1.2)`,
      `${pair.pair}'s own measured rate: ${m.winRate}% over ${m.n} backtested trades (train ${m.train}%, holdout ${m.holdout}%), not crypto's label. Break-even at an 80% payout is 55.6%, and the interval still includes it — that's why this is shadow`,
      clock.rollover
        ? 'Daily rollover (22:00–24:00 UTC): spreads widen and bid quotes jump in ways an OTC quote won\'t reproduce, so this candidate is logged under a pre-registered flag and kept out of the forward record'
        : `${clock.sessionLabel}. Shadow signal: shown here, never sent to Telegram, until 200 settled signals clear break-even and Franklin decides`,
    ],
  } };
}

// --- Storage --------------------------------------------------------------
// Its own tables, so forex can't pollute crypto's history, record or
// Telegram retry path by construction rather than by careful filtering.
const tablesReady = new WeakMap();
export function createForexTables(db) {
  if (!tablesReady.has(db)) {
    const work = (async () => {
      await db.query(`CREATE TABLE IF NOT EXISTS binary_forex_signals (
        id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
        asset VARCHAR(16) NOT NULL, direction ENUM('CALL','PUT') NOT NULL,
        entry_price DECIMAL(24,8) NOT NULL, reasons JSON DEFAULT NULL,
        window_start DATETIME(3) NOT NULL, created_at DATETIME(3) NOT NULL,
        expires_at DATETIME(3) NOT NULL, exit_price DECIMAL(24,8) DEFAULT NULL,
        result ENUM('won','lost','draw') DEFAULT NULL,
        rsi INT DEFAULT NULL, vol_ratio DECIMAL(8,3) DEFAULT NULL,
        regime VARCHAR(24) DEFAULT NULL, regime_direction VARCHAR(10) DEFAULT NULL,
        session VARCHAR(16) DEFAULT NULL,
        rollover BOOLEAN NOT NULL DEFAULT FALSE,
        measured_win_rate DECIMAL(5,1) DEFAULT NULL, measured_n INT DEFAULT NULL,
        UNIQUE (asset, window_start), INDEX created (created_at)
      ) ENGINE=InnoDB`);
      await db.query(`CREATE TABLE IF NOT EXISTS binary_forex_state (
        id INT NOT NULL PRIMARY KEY, summary JSON DEFAULT NULL,
        updated_at DATETIME(3) NOT NULL
      ) ENGINE=InnoDB`);
    })().catch(error => { tablesReady.delete(db); throw error; });
    tablesReady.set(db, work);
  }
  return tablesReady.get(db);
}

const rowsOf = result => Array.isArray(result?.[0]) ? result[0] : [];
const iso = v => v == null ? null
  : v instanceof Date ? v.toISOString()
  : new Date(String(v).replace(' ', 'T') + (String(v).endsWith('Z') ? '' : 'Z')).toISOString();

// Twelve Data doesn't publish a closed 1-minute forex candle at the close.
// Measured against the live feed on 2026-12-21, the candle was still absent
// 20s after the minute ended and present by 30s, which is why the first
// production boundaries honestly reported "hasn't been published" for both
// pairs: crypto finishes a few seconds past the boundary, well before the
// forex candle exists. The fix is one poll, later — not retries, because a
// retry per boundary would take the free tier past its 800 daily credits.
// A shadow signal therefore lands about 35s into its 60s window. That
// measures the backtested rule exactly (entry is still the boundary close),
// but it isn't a live entry anyone could take comfortably, and the page
// says so; promotion would need a faster feed as well as a proven record.
export const FOREX_POLL_DELAY_MS = 35000;

// One boundary's forex work. Called only for boundary pings, after crypto
// has finished; every failure mode returns a state instead of throwing, so
// the cycle that carries crypto can't be taken down by forex.
export async function runForexShadow(pool, { fetcher = fetch, now = Date.now,
    sleep = ms => new Promise(resolve => setTimeout(resolve, ms)),
    target = null, apiKey = process.env.TWELVEDATA_API_KEY } = {}) {
  const at = target ?? now();
  const clock = forexClock(at);
  const base = { boundaryAt: target == null ? null : new Date(target).toISOString(),
    checkedAt: new Date(now()).toISOString(), stored: [], settledCount: 0,
    assets: [] };
  if (!apiKey) return { ...base, state: 'awaiting-feed',
    note: 'Forex is built and waiting for its data feed. No Twelve Data key is configured yet, so nothing is fetched and crypto runs exactly as before.' };
  if (target == null) return { ...base, state: clock.open ? 'idle' : 'closed' };
  if (!clock.open) return { ...base, state: 'closed', reopensAt: clock.reopensAt,
    note: 'The forex market is closed for the weekend. No stale signals, no Saturday confidence.' };

  try {
    await createForexTables(pool);
    const waitMs = target + FOREX_POLL_DELAY_MS - now();
    if (waitMs > 0) await sleep(waitMs);
    base.checkedAt = new Date(now()).toISOString();
    base.pollDelaySeconds = Math.round((now() - target) / 1000);
    const fetched = await Promise.all(FOREX_PAIRS.map(async pair => {
      try { return { pair, candles: await fetchForexCandles(pair, apiKey, fetcher) }; }
      catch (error) { return { pair, candles: null,
        error: error?.name === 'TimeoutError' || /timeout|aborted/i.test(error?.message || '')
          ? 'the feed didn\'t answer inside 6 seconds'
          : String(error?.message || 'the feed failed').slice(0, 160) }; }
    }));

    // Settlement first, exact expiry candle or still pending. The exit
    // candle rides in this boundary's series, so settlement costs no extra
    // credit; it just lands a few minutes after expiry, which shadow can
    // live with.
    let settledCount = 0;
    const pending = rowsOf(await pool.execute(
      `SELECT id, asset, direction, entry_price, expires_at FROM binary_forex_signals
       WHERE result IS NULL AND expires_at <= UTC_TIMESTAMP(3)
       ORDER BY expires_at LIMIT 50`));
    for (const row of pending) {
      const series = fetched.find(f => f.pair.pair === row.asset)?.candles;
      const settled = series && settleExact(series, { direction: row.direction,
        entryPrice: row.entry_price, expiresAtMs: new Date(iso(row.expires_at)).getTime() });
      if (!settled) continue;
      const [updated] = await pool.execute(
        'UPDATE binary_forex_signals SET result=?, exit_price=? WHERE id=? AND result IS NULL',
        [settled.result, settled.exit, row.id]);
      if (updated?.affectedRows) settledCount++;
    }

    const assets = fetched.map(({ pair, candles, error }) => candles
      ? evaluateForex(pair, candles, target / 1000)
      : { pair: pair.pair, kind: 'forex', digits: pair.digits,
          measured: pair.measured, price: null, rsi: null, volRatio: null,
          regime: null, signal: null, session: clock.session,
          sessionLabel: clock.sessionLabel, rollover: clock.rollover,
          reason: `NO TRADE — this window was skipped because ${error}. Crypto already finished its boundary; forex never delays it, and the next boundary tries again.` });

    const stored = [];
    const entryAt = new Date(target), expiresAt = new Date(target + 60000);
    for (const asset of assets) {
      if (!asset.signal) continue;
      const [insert] = await pool.execute(
        `INSERT IGNORE INTO binary_forex_signals
         (asset, direction, entry_price, reasons, window_start, created_at,
          expires_at, rsi, vol_ratio, regime, regime_direction, session,
          rollover, measured_win_rate, measured_n)
         VALUES (?, ?, ?, ?, ?, UTC_TIMESTAMP(3), ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [asset.pair, asset.signal.direction, asset.price,
         JSON.stringify(asset.signal.reasons), entryAt, expiresAt,
         asset.rsi, asset.volRatio, asset.signal.regime,
         asset.signal.regimeDirection, asset.session,
         asset.rollover ? 1 : 0, asset.measured.winRate, asset.measured.n]);
      asset.signal.entryAt = entryAt.toISOString();
      asset.signal.expiresAt = expiresAt.toISOString();
      if (insert?.affectedRows) stored.push({ pair: asset.pair,
        direction: asset.signal.direction, rollover: asset.rollover,
        session: asset.session, rsi: asset.rsi,
        confidencePercent: asset.measured.winRate, measured: asset.measured,
        entryAt: entryAt.toISOString(), expiresAt: expiresAt.toISOString(),
        shadow: true });
    }

    const summary = { ...base, state: clock.rollover ? 'rollover' : 'active',
      session: clock.session, sessionLabel: clock.sessionLabel,
      stored, settledCount, assets };
    await pool.execute(
      `INSERT INTO binary_forex_state (id, summary, updated_at)
       VALUES (1, ?, UTC_TIMESTAMP(3))
       ON DUPLICATE KEY UPDATE summary=VALUES(summary), updated_at=UTC_TIMESTAMP(3)`,
      [JSON.stringify(summary)]).catch(() => {});
    return summary;
  } catch (error) {
    // A database hiccup in forex tables must not fail crypto's cycle.
    console.warn('Forex shadow cycle skipped:', error.code || 'internal');
    return { ...base, state: 'error',
      note: 'The forex shadow step hit a storage problem and skipped this window. Crypto was unaffected; the next boundary tries again.' };
  }
}

// --- The page's read model ------------------------------------------------
export function forexTally(rows) {
  const won = rows.filter(r => r.result === 'won').length;
  const lost = rows.filter(r => r.result === 'lost').length;
  const draws = rows.filter(r => r.result === 'draw').length;
  const winRate = won + lost ? Number((won / (won + lost) * 100).toFixed(1)) : null;
  return { won, lost, draws, n: won + lost, winRate,
    aboveBreakEven: winRate == null ? null : winRate > BREAK_EVEN * 100,
    units: Number((won * ASSUMED_PAYOUT - lost).toFixed(2)) };
}

export function promotionState(record) {
  const settled = record.n, needed = FOREX_PROMOTION_SETTLED;
  const clears = record.winRate != null && record.winRate > BREAK_EVEN * 100;
  return { settled, needed, remaining: Math.max(0, needed - settled),
    breakEven: Number((BREAK_EVEN * 100).toFixed(1)), clearsBreakEven: clears,
    eligible: settled >= needed && clears,
    criteria: `Promotion to Telegram needs at least ${needed} settled shadow signals (both pairs, rollover excluded) clearing the 55.6% break-even at 80% payout. Reaching the bar switches nothing on by itself — it makes the decision Franklin's, with the record in front of him.` };
}

export async function readForexState(pool, { now = Date.now,
    apiKey = process.env.TWELVEDATA_API_KEY } = {}) {
  const clock = forexClock(now());
  const state = !apiKey ? 'awaiting-feed' : !clock.open ? 'closed'
    : clock.rollover ? 'rollover' : 'active';
  let settled = [], history = [], last = null, pending = 0;
  try {
    await createForexTables(pool);
    settled = rowsOf(await pool.execute(
      `SELECT asset, direction, result, session, rollover, expires_at
       FROM binary_forex_signals WHERE result IS NOT NULL ORDER BY expires_at DESC`));
    history = rowsOf(await pool.execute(
      `SELECT asset, direction, entry_price, exit_price, reasons, window_start,
              expires_at, result, rsi, vol_ratio, regime, session, rollover,
              measured_win_rate, measured_n
       FROM binary_forex_signals ORDER BY window_start DESC LIMIT 20`));
    pending = rowsOf(await pool.execute(
      'SELECT COUNT(*) AS n FROM binary_forex_signals WHERE result IS NULL'))[0]?.n || 0;
    const row = rowsOf(await pool.execute(
      'SELECT summary, updated_at FROM binary_forex_state WHERE id = 1'))[0];
    last = row ? (typeof row.summary === 'string' ? JSON.parse(row.summary) : row.summary) : null;
  } catch { /* tables arrive with the first cycle; the page still renders */ }

  const counted = settled.filter(r => !Number(r.rollover));
  const rolloverRows = settled.filter(r => Number(r.rollover));
  const record = forexTally(counted);
  // Last boundary's readings only while they're recognisably recent; a
  // Friday snapshot must not pose as Monday's market.
  const fresh = last?.boundaryAt
    && now() - Date.parse(last.boundaryAt) < 15 * 60000 && clock.open;
  const pairView = pair => {
    const seen = fresh ? (last.assets || []).find(a => a.pair === pair.pair) : null;
    return { pair: pair.pair, digits: pair.digits, measured: pair.measured,
      typicalMovePips: pair.typicalMovePips,
      record: forexTally(counted.filter(r => r.asset === pair.pair)),
      price: seen?.price ?? null, rsi: seen?.rsi ?? null,
      volRatio: seen?.volRatio ?? null, regime: seen?.regime ?? null,
      candleCloseAt: seen?.candleCloseAt ?? null,
      signal: seen?.signal ?? null,
      reason: seen?.reason ?? null };
  };
  return {
    state, session: clock.session, sessionLabel: clock.sessionLabel,
    reopensAt: clock.reopensAt, shadow: true,
    breakEven: Number((BREAK_EVEN * 100).toFixed(1)),
    pairs: FOREX_PAIRS.map(pairView),
    record, pending: Number(pending) || 0,
    bySession: Object.fromEntries(['asian', 'london', 'overlap', 'new-york']
      .map(s => [s, forexTally(counted.filter(r => r.session === s))])),
    rolloverLog: { ...forexTally(rolloverRows),
      note: 'Rollover candidates (22:00–24:00 UTC) logged under a pre-registered flag, settled separately and kept out of the record above. The backtest showed 64.1% there, and spread widening is exactly why nobody should trust it yet.' },
    promotion: promotionState(record),
    rejected: FOREX_REJECTED, otcNote: FOREX_OTC_NOTE,
    lastBoundaryAt: last?.boundaryAt ?? null,
    feedNote: state === 'awaiting-feed'
      ? 'Built, tested and waiting for its data feed. Once the Twelve Data key is in Vercel and the site has redeployed, the next 5-minute boundary starts the shadow log on its own — there is no switch to flip here.'
      : state === 'closed'
        ? 'The forex market is closed for the weekend (Friday 22:00 to Sunday 22:00 UTC). No stale signals, no Saturday confidence.'
        : state === 'rollover'
          ? 'Daily rollover right now (22:00–24:00 UTC). Candidates get logged under the rollover flag, but nothing counts toward the record.'
          : 'Shadow — proving itself, not sent to Telegram. Twelve Data publishes a closed forex candle 20–30 seconds after the minute ends, so the engine polls once, 35 seconds past each 5-minute boundary, after crypto has finished its own. A shadow signal lands inside its 60-second window but too late for a comfortable live entry; promotion would need a faster feed as well as a proven record.',
    history: history.map(h => ({ ...h,
      reasons: typeof h.reasons === 'string' ? JSON.parse(h.reasons) : h.reasons,
      rollover: Boolean(Number(h.rollover)),
      window_start: iso(h.window_start), expires_at: iso(h.expires_at) })),
  };
}
