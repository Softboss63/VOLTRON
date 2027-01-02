// Forex shadow engine for the Binary Expert Trader (2026-12-21,
// docs/binary-trader-forex-shadow.md). A separate engine with its own
// evidence, because the crypto rule mostly didn't transfer — and the
// evidence got weaker the day it shipped, which is exactly why the labels
// below aren't the ones it shipped with. On 2026-12-22 Franklin ordered
// forex built the way crypto is built — frequent tiered signals,
// colour-coded, every tier labelled with its measured rate and the
// below-break-even ones labelled plainly rather than withheld — so
// Standard and Frequent ship beside Strong (about 23.5 counted signals a
// trading day across both pairs), each tier tracked separately forward. The first backtest covered
// August to mid-November 2026 and found GBP/USD Strong at 57.6% and
// USD/JPY at 56.3%. Extending the sample to January–13 November (about
// 323,000 1-minute candles a pair, 226 trading days, rollover excluded,
// original numbers reproduced exactly on the original window first) showed
// that window had caught the rule in its best stretch of the year: the two
// pairs together won 50.5% from January to 10 July (n=839), 57.3% in the
// recent holdout (n=627), and 53.4% over the full sample (n=1,466,
// -56.6 units). GBP/USD sits at 52.0% and USD/JPY at 54.6%, both below the
// 55.6% break-even at 80% payout, and the page says so plainly instead of
// keeping a favourable window as the headline. Eight additional setups
// were pre-registered and tested on the same sample; all ten primary cells
// failed holdout, so frequency stays what Strong alone produces, about 6.7
// signals a trading day (6.3 counted since the GBP/USD New York cell was
// suppressed on 2026-12-22; see forex-sessions.js). The recent holdout is the only reason this is
// still worth measuring forward, and the forward shadow record — not the
// backtest — decides whether there's anything here.
//
// Promotion criteria, written down before the first signal: forex starts
// in shadow, shown on the trader page with its own measured labels and
// never sent to Telegram. It becomes eligible for a promotion decision
// only after at least 200 settled shadow signals (both pairs, rollover
// excluded, draws excluded from the rate) whose win rate clears the 55.6%
// break-even. On the full-sample numbers that bar may well never be
// reached, and nothing in the copy should imply otherwise. Reaching it
// would still flip nothing by itself; the page shows the progress and
// Franklin decides.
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
import { analyzeFade, settleExact, BREAK_EVEN, ASSUMED_PAYOUT,
  STRONG_RSI_CALL, STRONG_RSI_PUT, VOL_RATIO_MIN } from './binary-analysis.js';
import { confirmationReading } from './binary-confirmation.js';
import { atr } from './binary-analysis.js';
import { forexSessions, sessionTierFor, isSuppressedCell,
  FOREX_PRIME_LABEL } from './forex-sessions.js';

// Full-sample labels (January–13 November 2026, rollover excluded).
// train is January–10 July, holdout 10 July–13 November, perDay is per
// trading day. Both win rates sit below break-even.
// Tiered labels, shipped design (ATR14/ATR60 > 1.2, GBP/USD New York-only
// suppression applied, rollover excluded), January-13 November 2026,
// 226 trading days, DST-correct sessions. Tier 1 Strong RSI <=25/>=75,
// Tier 2 Standard 26-30/70-74, Tier 3 Frequent 31-35/65-69 — the same
// bands and colours as crypto, with forex's own measured rates. Every
// tier sits below the 55.6% break-even on the full sample; Tier 1's
// recent holdout (58.0% pooled) is the only cell above it. Relaxing the
// ATR gate in liquid hours was tested and rejected: 36.3 signals a day
// at 52.2% against 23.5 a day at 52.9% with the gate kept — frequency
// bought by dilution, exactly what the labels would then hide.
const tierMeasured = (winRate, n, train, holdout, perDay) =>
  Object.freeze({ winRate, n, train, holdout, perDay });
export const FOREX_TIERS = Object.freeze([
  Object.freeze({ tier: 1, name: 'Strong', setup: 'forex-fade-1m-t1',
    rsiLabel: 'RSI \u226425 CALL / \u226575 PUT',
    indicator: Object.freeze({ colorName: 'deep green', fill: '#14532d',
      text: '#ffffff', border: '#166534', emoji: '\u{1F7E2}' }) }),
  Object.freeze({ tier: 2, name: 'Standard', setup: 'forex-fade-1m-t2',
    rsiLabel: 'RSI 26\u201330 CALL / 70\u201374 PUT',
    indicator: Object.freeze({ colorName: 'light green-yellow', fill: '#bef264',
      text: '#1a2e05', border: '#84cc16', emoji: '\u{1F7E2}\u{1F7E1}' }) }),
  Object.freeze({ tier: 3, name: 'Frequent', setup: 'forex-fade-1m-t3',
    rsiLabel: 'RSI 31\u201335 CALL / 65\u201369 PUT',
    indicator: Object.freeze({ colorName: 'yellow', fill: '#fde047',
      text: '#422006', border: '#eab308', emoji: '\u{1F7E1}' }) }),
]);
export const FOREX_PAIRS = Object.freeze([
  Object.freeze({ pair: 'GBP/USD', symbol: 'GBP/USD', digits: 5,
    typicalMovePips: 0.8,
    tiers: Object.freeze([
      tierMeasured(54.9, 579, 52.1, 59.5, 2.66),
      tierMeasured(51.7, 632, 51.9, 51.5, 2.93),
      tierMeasured(54.4, 975, 54.6, 54.0, 4.51),
    ]),
    // Headline measured stays Tier 1 for pair-level displays.
    measured: tierMeasured(54.9, 579, 52.1, 59.5, 2.66) }),
  Object.freeze({ pair: 'USD/JPY', symbol: 'USD/JPY', digits: 3,
    typicalMovePips: 1.3,
    tiers: Object.freeze([
      tierMeasured(54.6, 780, 52.3, 57.1, 3.54),
      tierMeasured(51.6, 864, 52.7, 50.1, 3.93),
      tierMeasured(51.3, 1280, 52.4, 49.8, 5.89),
    ]),
    measured: tierMeasured(54.6, 780, 52.3, 57.1, 3.54) }),
  // EUR/GBP added 2026-12-29 at Franklin's order for more frequent forex
  // predictions. Same rule, no tuning: full-day it was the only extra pair
  // above break-even (57.6/54.5/56.4, pooled 56.1), but the free Twelve
  // Data tier cannot carry a third full-day pair (864 > 800 credits), so
  // it is polled only while its home market is open (108 credits/day) and
  // its labels are that window's own measured cells: pooled 56.8%
  // (n=920, train 57.3, holdout 56.2), about 4.3 more signals a trading
  // day. Median 1-minute move is only ~0.3 pips — the worst quote-flip
  // risk of the three pairs, stated wherever it shows.
  Object.freeze({ pair: 'EUR/GBP', symbol: 'EUR/GBP', digits: 5,
    typicalMovePips: 0.3, pollWindow: 'london',
    tiers: Object.freeze([
      tierMeasured(57.8, 187, 54.6, 61.1, 0.86),
      tierMeasured(57.2, 276, 58.9, 55.1, 1.33),
      tierMeasured(56.2, 457, 57.4, 54.7, 2.15),
    ]),
    measured: tierMeasured(57.8, 187, 54.6, 61.1, 0.86) }),
]);
export const FOREX_SETUP = 'forex-fade-1m-t1'; // legacy rows; tiers carry their own setup ids
// Franklin, 2026-12-31: pick one market. GBP/USD is the only live
// execution and headline reporting pair. EUR/GBP remains a shadow
// specialist and USD/JPY remains shadow only; neither can deliver,
// trigger protection, or affect GBP/USD reporting.
export const FOREX_LIVE_PAIR = 'GBP/USD';
export const FOREX_SHADOW_PAIRS = Object.freeze(['EUR/GBP', 'USD/JPY']);
export const forexExecutionRole = pair => pair === FOREX_LIVE_PAIR ? 'live' : 'shadow';
// GBP/USD confirmation shadow lane (2027-01-02 weekend repair). Dominant
// direction, confirmation zones, pullback or break and retest entry,
// invalidation and market imperfection tolerance from
// binary-confirmation.js, with RSI stored as one feature only and never
// deciding direction. Own table, own forward record, settled at the same
// 5 minute expiry, compared honestly by win rate, profit factor, loss
// chains and frequency. It never sends Telegram, never gates delivery,
// never triggers protection and never enters Telegram history. Naive
// confirmation entries measured 47.98% at 5 minute expiry over about
// 5,500 in walk forward work, so this lane starts as evidence, not as a
// claim. Promotion needs at least 200 settled forward trades above the
// 55.6% break even and Franklin decision.
export const CONFIRMATION_SHADOW_SETUP = 'forex-confirmation-shadow-1m';
export const CONFIRMATION_SHADOW_MIN_SCORE = 50;
export const FOREX_CANDLE_MINUTES = 1;
export const FOREX_EXPIRY_MINUTES = 5;
export const FOREX_EVALUATION_CADENCE_MINUTES = 1;
export const FOREX_PROMOTION_SETTLED = 200;
export const FOREX_FEED_TIMEOUT_MS = 6000;
// The gates the page draws, sourced from the rule itself. The JSX used to
// have no way to say "19 points from a trigger" without hard-coding 25/75
// and 1.2 a second time, which is exactly the drift this codebase avoids.
export const FOREX_GATES = Object.freeze({ rsiCall: STRONG_RSI_CALL,
  rsiPut: STRONG_RSI_PUT, volRatioMin: VOL_RATIO_MIN });
// Strong fires about 6.7 times on a trading day across both pairs, so a
// page that only shows signals looks dead for hours while the engine is
// checking every five minutes. The last 12 boundary verdicts (an hour of
// checks) ride in the existing state JSON as a ring buffer — no new table,
// no extra credits, and a no-trade with a reason becomes something the user
// can actually see.
export const FOREX_VERDICT_HISTORY = 12;
// Readings older than this are labelled stale, never blanked: saved data
// with its age beats an empty card every time.
export const FOREX_STALE_AFTER_MINUTES = 15;
// The sample behind every label on the page, in one place.
export const FOREX_SAMPLE_NOTE = 'January to 13 November 2026, about 323,000 1-minute candles a pair over 226 trading days, the exact shipped tiered rule, no threshold tuning, rollover excluded, GBP/USD New York-only suppressed at every tier (that cell won 36.4% at Strong, 50.0% at Standard, 44.5% at Frequent). GBP/USD+USD/JPY pooled by tier: Strong 54.7% (n=1,359; holdout 58.0%), Standard 51.7% (n=1,496; holdout 50.7%), Frequent 52.6% (n=2,255; holdout 51.6%) — every tier below the 55.6% break-even on the full sample. EUR/GBP, polled only in its home-market hours since 2026-12-29, measured 56.8% pooled in that window (n=920; train 57.3%, holdout 56.2%). Franklin approved Telegram delivery on 2026-12-29 knowing the forward record was 45-45 (50%), below break-even; delivery is behind his on/off switch, stale signals are never sent, and the forward record keeps deciding what any tier is worth. From 2026-12-31 GBP/USD is the only live execution and headline reporting pair; EUR/GBP is a shadow specialist and USD/JPY is shadow only.';
// Expected frequency, summed from the measured per-trading-day constants
// above rather than restated by hand.
export const FOREX_EXPECTED = Object.freeze((() => {
  const livePair = FOREX_PAIRS.find(p => p.pair === FOREX_LIVE_PAIR);
  const perTradingDay = Number(livePair.tiers
    .reduce((sum, t) => sum + t.perDay, 0).toFixed(1));
  return { perTradingDay, boundariesPerTradingDay: 288,
    note: `GBP/USD only for live execution and headline reporting. Over the full January-November sample its three tiers together averaged about ${perTradingDay} counted predictions a trading day, out of 288 five-minute boundaries. GBP/USD tiers sit below the 55.6% break-even on the full sample and say so plainly. EUR/GBP remains a shadow specialist and USD/JPY remains shadow only; neither delivers to Telegram or affects GBP/USD protection or reporting. GBP/USD is delivered only while Franklin's switch is on and only when still fresh enough to enter. Frequency with honest labels, not frequency dressed as quality.` };
})());
// What didn't earn a place, kept beside the engine so the page shows the
// exact measured numbers instead of a paraphrase.
export const FOREX_REJECTED = Object.freeze([
  { pair: 'EUR/USD', reason: 'Strong won 50.9% over 692 trades on the extended January–November sample, 51.8% in holdout, and the liquid London/overlap hours didn\'t rescue it (54.0%). The deepest market on earth doesn\'t overshoot the way crypto does.' },
  { pair: 'AUD/USD', reason: 'Strong won 50.9% over 593 trades, 51.9% in holdout. There was never an edge here, and only about one signal a day to gain.' },
  { pair: 'XAU/USD', reason: 'Gold won 50.6% at Strong and 45.5% in holdout on the original August–November window, and it wasn\'t retested — it doesn\'t ship at any tier.' },
  { pair: 'Relaxed volatility gate', reason: 'Dropping the ATR gate to 1.0 in London/overlap hours for Standard and Frequent was tested on the full sample: 36.3 signals a day at 52.2% against 23.5 a day at 52.9% with the gate kept. Frequency bought by dilution, so the gate stays at 1.2 for every tier.' },
  { pair: 'Book candlestick/chart patterns', reason: 'Fourteen families from Franklin\'s two trading books (engulfing, pin bar, doji, stars, harami, tweezers, inside-bar forms, range/compression breakouts and more) were pre-registered and tested at 1-minute expiry. All fourteen rejected: the best, doji reversal, won 51.5% in holdout (n=14,545) against the 55.6% break-even. Both books warn against exactly this timeframe, and no book setup ships as a standalone 1 minute expiry signal. Franklin primary configuration from 2026-12-31 is 1 minute candlestick and shape reading with 5 minute expiry; book patterns are confluence features in shadow, not live triggers.' },
  { pair: 'Every-minute RSI evaluation', reason: 'Measured 2026-12-22: about 5x frequency (GBP/USD 53.8/day, USD/JPY 68.3/day) at 51.7-52.6% pooled — dilution toward a coin flip, consecutive signals highly correlated, and 2,880 Twelve Data credits a day against the 800 free cap. Frequency comes from more pairs, not weaker rules.' },
  { pair: 'Late entry / next-minute framing', reason: 'Measured 2026-12-29: entering 60 seconds after the boundary close collapses the snapback (GBP/USD 50.5%, EUR/GBP 51.1% pooled; USD/JPY 52.5%). At about 30-40 seconds late the rates roughly hold, so delivery is capped at a 45-second signal age and anything older is shadow-logged, never sent.' },
  { pair: 'Eight new setups', reason: 'Trend pullbacks, Asian range fades, Bollinger fades, hour sweeps and breakouts, momentum bursts, EMA-distance fades, liquid-hour EUR/AUD and every-minute Strong were pre-registered and tested on January–November. All ten primary cells failed holdout, most with four-figure samples. Frequency was easy — some print over a hundred signals a day — they just lose.' },
]);
export const FOREX_OTC_NOTE = 'A typical 1-minute move on these signals is 0.8 pips for GBP/USD, 1.3 pips for USD/JPY and only about 0.3 pips for EUR/GBP. A Pocket Option or Binomo quote only needs to differ from spot by a fraction of a pip to flip a large share of outcomes, and a generated OTC price may not contain the 5-minute-boundary snapback at all. That quote gap is exactly why forex proves itself in shadow first.';

// --- The market clock -----------------------------------------------------
// All UTC, as backtested. The week closes Friday 22:00 and reopens Sunday
// 22:00; 22:00-24:00 on a trading day is rollover, when spreads widen
// sharply and the backtest's flattering 64.1% isn't trustworthy.
//
// Holiday closures (2027-01-02 weekend repair, Franklin approved): spot
// forex has no central exchange, and most bank holidays only thin
// liquidity, so they stay open here. The full closures are Christmas Day
// and New Year's Day, when almost every bank and broker stops, plus Good
// Friday for GBP/USD because London and CME currency futures are closed.
// Each holiday closure runs 22:00 UTC the evening before to 22:00 UTC on
// the holiday (5pm New York in winter), merging with the weekend when
// they touch, which is how the Thursday night New Year close of
// 2026-12-31 is recognised instead of treated like a normal Friday.
// Observed weekday shifts apply when Christmas or New Year falls on a
// weekend: Saturday moves to the preceding Friday, Sunday to Monday.
const DAY_MS = 86400000;
function easterSundayUtc(year) {
  // Anonymous Gregorian computus.
  const a = year % 19, b = Math.floor(year / 100), c = year % 100;
  const d = Math.floor(b / 4), e = b % 4, f = Math.floor((b + 8) / 25);
  const g = Math.floor((b - f + 1) / 3);
  const h = (19 * a + b - d - g + 15) % 30;
  const i = Math.floor(c / 4), k = c % 4;
  const l = (32 + 2 * e + 2 * i - h - k) % 7;
  const m = Math.floor((a + 11 * h + 22 * l) / 451);
  const month = Math.floor((h + l - 7 * m + 114) / 31);
  const day = ((h + l - 7 * m + 114) % 31) + 1;
  return Date.UTC(year, month - 1, day);
}
export function forexHolidayClosures(year) {
  const observed = (month, day, name) => {
    let date = Date.UTC(year, month, day);
    const dow = new Date(date).getUTCDay();
    if (dow === 6) date -= DAY_MS;
    else if (dow === 0) date += DAY_MS;
    return { name, date };
  };
  return [
    observed(0, 1, "New Year's Day"),
    { name: 'Good Friday', date: easterSundayUtc(year) - 2 * DAY_MS },
    observed(11, 25, 'Christmas Day'),
  ].map(({ name, date }) => ({ name,
    closesAt: date - 2 * 3600000, // 22:00 UTC the evening before
    reopensAt: date + 22 * 3600000 })); // 22:00 UTC on the holiday
}
function weekendReopen(ms) {
  const d = new Date(ms), day = d.getUTCDay();
  const open = new Date(d); open.setUTCHours(22, 0, 0, 0);
  open.setUTCDate(open.getUTCDate() + ((7 - day) % 7));
  if (open.getTime() <= ms) open.setUTCDate(open.getUTCDate() + 7);
  return open.getTime();
}
export function forexClock(ms) {
  const d = new Date(ms);
  const day = d.getUTCDay(), hour = d.getUTCHours();
  const weekendClosed = day === 6 || (day === 5 && hour >= 22) || (day === 0 && hour < 22);
  const year = d.getUTCFullYear();
  const holiday = [year - 1, year, year + 1]
    .flatMap(forexHolidayClosures)
    .find(h => ms >= h.closesAt && ms < h.reopensAt);
  if (weekendClosed || holiday) {
    // Reopen is the later of the weekend and holiday ends, iterated so a
    // holiday touching the weekend merges into one closure.
    let reopen = weekendClosed ? weekendReopen(ms) : holiday.reopensAt;
    if (holiday) reopen = Math.max(reopen, holiday.reopensAt);
    for (let guard = 0; guard < 4; guard++) {
      const atReopen = forexClockOpenCheck(reopen);
      if (atReopen) break;
      reopen = Math.max(weekendReopen(reopen), reopen + DAY_MS);
      const nextHoliday = [year - 1, year, year + 1, year + 2]
        .flatMap(forexHolidayClosures)
        .find(h => reopen >= h.closesAt && reopen < h.reopensAt);
      if (nextHoliday) reopen = Math.max(reopen, nextHoliday.reopensAt);
    }
    return { open: false, rollover: false, session: 'closed',
      sessionLabel: 'Market closed', holiday: holiday?.name ?? null,
      closedReason: holiday ? `${holiday.name} holiday closure` : 'Weekend closure',
      reopensAt: new Date(reopen).toISOString() };
  }
  const session = hour >= 22 ? 'rollover' : hour < 8 ? 'asian'
    : hour < 13 ? 'london' : hour < 17 ? 'overlap' : 'new-york';
  const labels = { asian: 'Asian session', london: 'London session',
    overlap: 'London/New York overlap', 'new-york': 'New York session',
    rollover: 'Daily rollover' };
  return { open: true, rollover: session === 'rollover', session,
    sessionLabel: labels[session], holiday: null, closedReason: null,
    reopensAt: null };
}
function forexClockOpenCheck(ms) {
  const d = new Date(ms), day = d.getUTCDay(), hour = d.getUTCHours();
  if (day === 6 || (day === 5 && hour >= 22) || (day === 0 && hour < 22)) return false;
  const year = d.getUTCFullYear();
  return ![year - 1, year, year + 1].flatMap(forexHolidayClosures)
    .some(h => ms >= h.closesAt && ms < h.reopensAt);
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
  const sessions = forexSessions(boundarySec * 1000);
  const latest = (candles || []).reduce((max, c) => Math.max(max, c.time), 0);
  const common = { pair: pair.pair, kind: 'forex', executionRole: forexExecutionRole(pair.pair), digits: pair.digits,
    measured: pair.measured, session: clock.rollover ? 'rollover'
      : sessions.primary ?? 'none',
    sessionLabel: clock.sessionLabel, rollover: clock.rollover,
    sessions: sessions.active, primarySession: sessions.primary,
    overlaps: sessions.overlaps,
    latestCandleCloseAt: latest ? new Date((latest + 60) * 1000).toISOString() : null,
    ...base };
  if (!signal) {
    // analyzeFade's reasons describe crypto's tiers; restate the two that
    // would mislead here. Candle-hygiene reasons pass through untouched.
    const own = base.rsi != null && /isn't stretched/.test(reason || '')
      ? `NO TRADE — RSI ${base.rsi} isn't stretched enough for any tier (the widest, Frequent, needs \u226435 for a CALL or \u226565 for a PUT). Waiting.`
      : base.rsi != null && /volatility isn't expanding/.test(reason || '')
        ? `NO TRADE — RSI ${base.rsi} reaches a tier, but volatility isn't expanding (ATR14/ATR60 = ${base.volRatio ?? '—'}, needs > 1.2). Every tier keeps that gate: relaxing it in liquid hours measured 36.3 signals a day at 52.2% against 23.5 at 52.9% with it kept. Waiting.`
        : reason;
    return { ...common, signal: null, reason: own };
  }
  const tierDef = FOREX_TIERS[signal.tier - 1];
  const m = pair.tiers[signal.tier - 1];
  // Session intelligence, internal only: the GBP/USD New York cell is
  // suppressed at every tier (Strong 36.4%, Standard 50.0%, Frequent
  // 44.5% on the full sample), everything else is marked prime or
  // standard session. The verdict explains the suppression; the signal
  // is never stored or counted.
  if (!clock.rollover && isSuppressedCell(pair.pair, sessions))
    return { ...common, signal: null, suppressed: true,
      suppressedDirection: signal.direction, suppressedTier: signal.tier,
      sessionTier: 'suppressed',
      reason: `SUPPRESSED — RSI ${base.rsi} reached ${tierDef.name} ${signal.direction}, but GBP/USD in this market window won only 36.4% at Strong, 50.0% at Standard and 44.5% at Frequent over the full January–November sample. The engine does not count this window at any tier; it is explained here and stored nowhere.` };
  const sessionTier = sessionTierFor(pair.pair, sessions);
  const below = m.winRate < BREAK_EVEN * 100;
  return { ...common, reason: null, sessionTier, measured: m, signal: {
    direction: signal.direction, setup: tierDef.setup,
    setupName: `Forex fade 1-minute · Tier ${tierDef.tier} ${tierDef.name}`,
    tier: tierDef.tier, tierName: tierDef.name, indicator: tierDef.indicator,
    confidencePercent: m.winRate, measured: m, shadow: pair.pair !== FOREX_LIVE_PAIR, executionRole: forexExecutionRole(pair.pair),
    belowBreakEven: below,
    rollover: clock.rollover, session: common.session,
    sessionLabel: clock.sessionLabel, sessions: sessions.active,
    primarySession: sessions.primary, sessionTier,
    sessionTierLabel: 'Market timing is handled inside the engine and never displayed.',
    regime: signal.regime, regimeLabel: signal.regimeLabel,
    regimeDirection: signal.regimeDirection,
    reasons: [
      `Tier ${tierDef.tier} ${tierDef.name} (${tierDef.rsiLabel}): RSI(14) ${base.rsi} into the 5-minute close, with volatility expanding (ATR14/ATR60 = ${base.volRatio} > 1.2)`,
      `${pair.pair} ${tierDef.name}'s own measured rate over the full January–November sample: ${m.winRate}% over ${m.n} backtested trades (January–10 July ${m.train}%, recent holdout ${m.holdout}%), not crypto's label.${below ? ' That is below the 55.6% break-even at an 80% payout — labelled plainly, the way crypto\'s Frequent tier is, so frequency never dresses as quality.' : ''} 'The forward record for this tier decides what it is worth`,
      'Market timing is handled inside the engine and never displayed; the label above is the pair-and-tier rate either way.',
      clock.rollover
        ? 'Daily rollover (22:00–24:00 UTC): spreads widen and bid quotes jump in ways an OTC quote won\'t reproduce, so this candidate is logged under a pre-registered flag, kept out of the forward record and never sent'
        : 'Delivered to Telegram only while Franklin\'s switch is on and only if still fresh enough to enter (45-second age cap); stale, recovered or protection-blocked signals are shadow-logged with the reason, never sent late. Franklin approved delivery on 2026-12-29 knowing the forward record was below break-even.',
    ],
  } };
}

// --- Storage --------------------------------------------------------------
// Its own tables, so forex can't pollute crypto's history, record or
// Telegram retry path by construction rather than by careful filtering.
const rowsOf = result => Array.isArray(result?.[0]) ? result[0] : [];
const iso = v => v == null ? null
  : v instanceof Date ? v.toISOString()
  : new Date(String(v).replace(' ', 'T') + (String(v).endsWith('Z') ? '' : 'Z')).toISOString();

const tablesReady = new WeakMap();
// Columns added 2026-12-22 for session intelligence. Production tables
// already exist, so creation alone can't add them: the migration checks
// information_schema and adds only what's missing, which makes it
// idempotent on fresh, existing and already-migrated tables alike.
export const FOREX_SIGNAL_COLUMNS = Object.freeze({
  setup: "setup VARCHAR(48) NOT NULL DEFAULT 'forex-fade-1m-strong'",
  sessions: 'sessions JSON DEFAULT NULL',
  session_tier: 'session_tier VARCHAR(16) DEFAULT NULL',
  // Delivery audit (2026-12-29): whether this signal actually reached
  // Telegram, how many chats, at what signal age, and why not if it
  // didn't. Delivered rows feed the two-loss chain like crypto's.
  delivered: 'delivered BOOLEAN NOT NULL DEFAULT FALSE',
  telegram_sent: 'telegram_sent INT NOT NULL DEFAULT 0',
  delivery_age_seconds: 'delivery_age_seconds INT DEFAULT NULL',
  delivery_note: 'delivery_note VARCHAR(255) DEFAULT NULL',
  telegram_delivered_at: 'telegram_delivered_at DATETIME(3) DEFAULT NULL',
});
export async function migrateForexTables(db) {
  const columns = rowsOf(await db.execute(
    `SELECT COLUMN_NAME AS name FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'binary_forex_signals'`));
  // An empty answer means the table was just created above with the new
  // shape (or a test fake with no catalog); there is nothing to add.
  if (columns.length) {
    const have = new Set(columns.map(c => String(c.name ?? c.COLUMN_NAME).toLowerCase()));
    for (const [name, definition] of Object.entries(FOREX_SIGNAL_COLUMNS))
      if (!have.has(name))
        await db.query(`ALTER TABLE binary_forex_signals ADD COLUMN ${definition}`);
  }
  const indexes = rowsOf(await db.execute(
    `SELECT INDEX_NAME AS name, NON_UNIQUE AS nonUnique,
            GROUP_CONCAT(COLUMN_NAME ORDER BY SEQ_IN_INDEX) AS cols
     FROM information_schema.STATISTICS
     WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'binary_forex_signals'
     GROUP BY INDEX_NAME, NON_UNIQUE`));
  if (indexes.length) {
    const unique = indexes.filter(i => !Number(i.nonUnique));
    const wanted = unique.some(i => i.cols === 'asset,window_start,setup');
    if (!wanted) {
      const old = unique.find(i => i.cols === 'asset,window_start');
      if (old && old.name !== 'PRIMARY')
        await db.query(`ALTER TABLE binary_forex_signals DROP INDEX \`${String(old.name).replace(/`/g, '')}\``);
      await db.query(`ALTER TABLE binary_forex_signals
        ADD UNIQUE KEY uniq_forex_asset_window_setup (asset, window_start, setup)`);
    }
  }
}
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
        setup VARCHAR(48) NOT NULL DEFAULT 'forex-fade-1m-strong',
        sessions JSON DEFAULT NULL, session_tier VARCHAR(16) DEFAULT NULL,
        delivered BOOLEAN NOT NULL DEFAULT FALSE,
        telegram_sent INT NOT NULL DEFAULT 0,
        delivery_age_seconds INT DEFAULT NULL,
        delivery_note VARCHAR(255) DEFAULT NULL,
        telegram_delivered_at DATETIME(3) DEFAULT NULL,
        rollover BOOLEAN NOT NULL DEFAULT FALSE,
        measured_win_rate DECIMAL(5,1) DEFAULT NULL, measured_n INT DEFAULT NULL,
        UNIQUE KEY uniq_forex_asset_window_setup (asset, window_start, setup),
        INDEX created (created_at)
      ) ENGINE=InnoDB`);
      await db.query(`CREATE TABLE IF NOT EXISTS binary_forex_state (
        id INT NOT NULL PRIMARY KEY, summary JSON DEFAULT NULL,
        updated_at DATETIME(3) NOT NULL
      ) ENGINE=InnoDB`);
      await db.query(`CREATE TABLE IF NOT EXISTS binary_forex_confirmation_shadow (
        id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
        asset VARCHAR(16) NOT NULL, direction ENUM('CALL','PUT') NOT NULL,
        entry_price DECIMAL(24,8) NOT NULL,
        window_start DATETIME(3) NOT NULL, created_at DATETIME(3) NOT NULL,
        expires_at DATETIME(3) NOT NULL, exit_price DECIMAL(24,8) DEFAULT NULL,
        result ENUM('won','lost','draw') DEFAULT NULL,
        kind VARCHAR(24) DEFAULT NULL, dominant VARCHAR(16) DEFAULT NULL,
        score INT DEFAULT NULL, similarity_band VARCHAR(16) DEFAULT NULL,
        invalidation DECIMAL(24,8) DEFAULT NULL, rsi INT DEFAULT NULL,
        reasons JSON DEFAULT NULL,
        UNIQUE KEY uniq_confirmation_window (window_start),
        INDEX created (created_at)
      ) ENGINE=InnoDB`);
      await migrateForexTables(db);
    })().catch(error => { tablesReady.delete(db); throw error; });
    tablesReady.set(db, work);
  }
  return tablesReady.get(db);
}


// Twelve Data doesn't publish a closed 1-minute forex candle at the close,
// and its latency has a tail. Measured 2026-12-22 against the demo symbol,
// the boundary candle first appeared 16.8–39.8s after the minute ended and
// 1 in 9 checks was still unpublished past 35s — so the old single poll at
// +35s silently dropped whole boundaries, which is why forex could look
// dead for hours. The fix is a later first poll plus one bounded retry:
// poll at +50s, and only for a pair whose boundary candle is still
// unpublished, retry once at +80s. The credit math stays inside the free
// tier: boundary polling is 2 pairs × 288 boundaries = 576 credits on a
// full trading day, retries are hard-capped at 160 a UTC day (persisted in
// the feed-health counters, so a restart can't reset the budget), and
// 576 + 160 = 736 < 800. A shadow signal therefore lands about 50s into
// its 60s window, later still on a recovered retry. That measures the
// backtested rule exactly (entry is still the boundary close), but it
// isn't a live entry anyone could take comfortably, and the page says so;
// promotion would need a faster feed as well as a proven record.
export const FOREX_POLL_DELAY_MS = 35000;
export const FOREX_RETRY_DELAY_MS = 50000;
export const FOREX_RETRY_DAILY_CAP = 70;
// Send-time age cap (2026-12-29, Franklin approved Telegram delivery):
// entering ~60s after the boundary measured 50.5-52.5% pooled — the
// snapback is gone — while ~30-40s roughly holds. A signal older than
// this at send time is shadow-logged with the reason, never sent stale.
export const FOREX_SEND_MAX_AGE_MS = 45000;
// Background execution can be dropped silently: on 2026-12-22 the 05:30 UTC
// boundary verdict never landed (05:25 and 05:35 did, no error logged,
// feed health counted 35 checked where 36 boundaries had passed since the
// session engine deployed). waitUntil is a fast response, not a guarantee,
// so a missing verdict is recovered, not mourned: mid-minute cycles ask
// for the latest boundary once its poll+retry window has passed
// (FOREX_RECOVERY_AFTER_MS), and a normal boundary run gap-fills any
// boundaries missing since the previous verdict from the same fetched
// series — the 180-candle series contains them, so recovery costs no
// extra credits beyond the one recovery fetch (2 credits, capped at
// FOREX_RECOVERY_DAILY_CAP boundaries a day: 576 + 160 + 40 = 776 < 800).
// Recovered verdicts are labelled, and feed health counts missed and
// recovered boundaries honestly instead of only counting checks that ran.
export const FOREX_RECOVERY_AFTER_MS = 150000;
export const FOREX_RECOVERY_DAILY_CAP = 12;
// Gap fill from the same series is credit-free; the 300-candle series
// still holds the 180-candle rule window for boundaries up to ~2 hours
// old, so fill up to 24 instead of dropping the oldest hole forever
// (2026-12-29: 25 missed, 21 recovered, 4 dropped by the old cap of 6).
export const FOREX_GAP_FILL_MAX = 24;

// Feed health, persisted in the state summary JSON and reset each UTC
// day: the engine showing its work, so a missed boundary is a counted,
// explained event instead of a silent gap. `retried` doubles as the
// day's retry-credit spend against FOREX_RETRY_DAILY_CAP.
export const emptyFeedHealth = dayUtc => ({ dayUtc, boundariesChecked: 0,
  pairChecks: 0, unpublished: 0, retried: 0, recovered: 0, timeouts: 0,
  errors: 0, missedBoundaries: 0, recoveredBoundaries: 0,
  lastMissAt: null });
export function mergeFeedHealth(previous, boundaryAt, delta) {
  const dayUtc = String(boundaryAt).slice(0, 10);
  const base = previous?.dayUtc === dayUtc
    ? { ...emptyFeedHealth(dayUtc), ...previous } : emptyFeedHealth(dayUtc);
  for (const key of ['boundariesChecked', 'pairChecks', 'unpublished',
    'retried', 'recovered', 'timeouts', 'errors', 'missedBoundaries',
    'recoveredBoundaries'])
    base[key] += delta[key] || 0;
  if (delta.missed) base.lastMissAt = boundaryAt;
  return base;
}

// One boundary's verdicts, small enough to keep a dozen in the state JSON.
// The reason travels in full — the page shortens it for the list, but the
// stored record shouldn't be the shortened copy. Attempts, poll delay and
// the latest candle close ride along so every boundary can show whether
// the feed, not the rule, decided it.
const verdictEntry = summary => ({ boundaryAt: summary.boundaryAt,
  checkedAt: summary.checkedAt,
  recovered: Boolean(summary.recovered),
  pollDelaySeconds: summary.pollDelaySeconds ?? null,
  pairs: (summary.assets || []).map(a => ({ pair: a.pair,
    direction: a.signal?.direction ?? null,
    tier: a.signal?.tier ?? a.suppressedTier ?? null,
    tierName: a.signal?.tierName ?? null,
    suppressed: Boolean(a.suppressed),
    suppressedDirection: a.suppressedDirection ?? null,

    attempts: a.attempts ?? 1, latePoll: Boolean(a.latePoll),
    pollDelaySeconds: a.pollDelaySeconds ?? summary.pollDelaySeconds ?? null,
    latestCandleCloseAt: a.latestCandleCloseAt ?? null,
    rsi: a.rsi ?? null, volRatio: a.volRatio ?? null,
    price: a.price ?? null, rollover: Boolean(a.rollover),
    reason: a.signal ? null : (a.reason ?? null) })) });

// Newest first, one entry per boundary (a rerun of the same boundary
// replaces its own entry rather than duplicating it), capped at the last
// dozen. Anything malformed in the previous summary is dropped instead of
// carried forward forever.
export function mergeVerdictHistory(previous, summary) {
  const kept = (Array.isArray(previous) ? previous : [])
    .filter(v => v?.boundaryAt && v.boundaryAt !== summary.boundaryAt
      && Array.isArray(v.pairs));
  return [verdictEntry(summary), ...kept]
    .sort((a, b) => Date.parse(b.boundaryAt) - Date.parse(a.boundaryAt))
    .slice(0, FOREX_VERDICT_HISTORY);
}

const parseSummary = row => {
  if (!row) return null;
  try {
    return typeof row.summary === 'string' ? JSON.parse(row.summary) : row.summary;
  } catch { return null; }
};

// One boundary's forex work. Called after crypto has finished, for
// boundary pings and for missed-boundary pings alike (crypto's 15s
// emission cutoff must not silence forex: a ping 16–60s late still polls
// this boundary, immediately if the +50s mark has passed). Every failure
// mode returns a state instead of throwing, so the cycle that carries
// crypto can't be taken down by forex. A boundary already checked is
// returned from the stored summary with zero upstream calls, so a late
// ping, a rerun and the schedule can never double-run or double-charge it.
export async function runForexShadow(pool, { fetcher = fetch, now = Date.now,
    sleep = ms => new Promise(resolve => setTimeout(resolve, ms)),
    target = null, apiKey = process.env.TWELVEDATA_API_KEY,
    deliver = null, protection = null, refreshProtection = null } = {}) {
  const at = target ?? now();
  const clock = forexClock(at);
  const base = { boundaryAt: target == null ? null : new Date(target).toISOString(),
    checkedAt: new Date(now()).toISOString(), stored: [], settledCount: 0,
    assets: [] };
  if (!apiKey) return { ...base, state: 'awaiting-feed',
    note: 'Forex is built and waiting for its data feed. No Twelve Data key is configured yet, so nothing is fetched and crypto runs exactly as before.' };
  if (target == null) return { ...base, state: clock.open ? 'idle' : 'closed' };
  if (!clock.open) return { ...base, state: 'closed', reopensAt: clock.reopensAt,
    note: `The forex market is closed (${clock.closedReason || 'weekend closure'}). No stale signals, no closed market confidence.` };

  try {
    await createForexTables(pool);
    // Previous summary first: it carries the verdict history, the day's
    // feed health (and with it the retry budget already spent) and the
    // dedupe record for this boundary.
    const previous = await pool.execute(
      'SELECT summary FROM binary_forex_state WHERE id = 1')
      .then(result => parseSummary(rowsOf(result)[0]))
      .catch(() => null);
    const alreadyChecked = previous?.boundaryAt === base.boundaryAt
      && previous?.assets?.length
      || (previous?.verdictHistory || [])
        .some(v => v?.boundaryAt === base.boundaryAt);
    if (alreadyChecked)
      return { ...previous, deduped: true, stored: [] };
    // Asked for this boundary long after its poll window: the original
    // background check was dropped, and this run is the recovery.
    const recovery = now() - target > FOREX_RECOVERY_AFTER_MS;
    const dayUtc = base.boundaryAt.slice(0, 10);
    const healthBefore = previous?.feedHealth?.dayUtc === dayUtc
      ? previous.feedHealth : emptyFeedHealth(dayUtc);
    let retryBudget = Math.max(0, FOREX_RETRY_DAILY_CAP - (healthBefore.retried || 0));

    const boundarySec = target / 1000;
    const hasBoundaryCandle = candles =>
      (candles || []).some(c => c.time === boundarySec - 60);
    const fetchPair = async pair => {
      try {
        return { pair, candles: await fetchForexCandles(pair, apiKey, fetcher),
          attempts: 1, latePoll: false,
          pollDelaySeconds: Math.round((now() - target) / 1000) };
      } catch (error) {
        const timeout = error?.name === 'TimeoutError'
          || /timeout|aborted/i.test(error?.message || '');
        return { pair, candles: null, attempts: 1, latePoll: false, timeout,
          pollDelaySeconds: Math.round((now() - target) / 1000),
          error: timeout ? 'the feed didn\'t answer inside 6 seconds'
            : String(error?.message || 'the feed failed').slice(0, 160) };
      }
    };

    const recoveryCapSpent = recovery
      && (healthBefore.recoveredBoundaries || 0) >= FOREX_RECOVERY_DAILY_CAP;
    // Missing boundaries since the previous verdict, computed before the
    // fetch so a windowed pair (EUR/GBP, home-market hours only) is
    // fetched when a gap boundary fell inside its window even if the
    // target boundary is outside it. Gap verdicts fill from the same
    // series at no extra credit cost.
    const gapBoundaries = [];
    if (previous?.boundaryAt) {
      const prevMs = Date.parse(previous.boundaryAt);
      const known = new Set((previous.verdictHistory || [])
        .map(v => v?.boundaryAt));
      for (let t = prevMs + 300000; t < target; t += 300000) {
        const isoT = new Date(t).toISOString();
        if (isoT.slice(0, 10) !== dayUtc || known.has(isoT)) continue;
        if (!forexClock(t).open) continue;
        gapBoundaries.push(t);
      }
    }
    const gapFill = gapBoundaries.slice(-FOREX_GAP_FILL_MAX);
    const pairActiveAt = (pair, ms) => !pair.pollWindow
      || forexSessions(ms).active.includes(pair.pollWindow);
    const activePairs = FOREX_PAIRS.filter(pair =>
      pairActiveAt(pair, target) || gapFill.some(t => pairActiveAt(pair, t)));
    const waitMs = target + FOREX_POLL_DELAY_MS - now();
    if (waitMs > 0) await sleep(waitMs);
    base.checkedAt = new Date(now()).toISOString();
    base.pollDelaySeconds = Math.round((now() - target) / 1000);
    const fetched = recoveryCapSpent
      ? activePairs.map(pair => ({ pair, candles: null, attempts: 0,
          latePoll: false, pollDelaySeconds: base.pollDelaySeconds,
          error: 'the daily recovery budget is spent' }))
      : await Promise.all(activePairs.map(fetchPair));

    // One bounded retry, only where the boundary candle is unpublished
    // (a fetch error or timeout is not retried — it may be a rate limit,
    // and hammering it helps nobody), only inside the persisted daily
    // cap. Labelled attempts/latePoll so the verdict shows the recovery.
    const delta = { boundariesChecked: 1, pairChecks: fetched.length,
      unpublished: 0, retried: 0, recovered: 0, timeouts: 0, errors: 0,
      missedBoundaries: recovery ? 1 : 0,
      recoveredBoundaries: recovery && !recoveryCapSpent ? 1 : 0,
      missed: recoveryCapSpent };
    const retryable = fetched.filter(f => f.candles && !hasBoundaryCandle(f.candles));
    delta.unpublished = retryable.length;
    if (retryable.length && retryBudget > 0) {
      const retryWait = target + FOREX_RETRY_DELAY_MS - now();
      if (retryWait > 0) await sleep(retryWait);
      for (const entry of retryable) {
        if (retryBudget <= 0) break;
        retryBudget--; delta.retried++;
        const again = await fetchPair(entry.pair);
        entry.attempts = 2; entry.latePoll = true;
        entry.pollDelaySeconds = again.pollDelaySeconds;
        if (again.candles) {
          entry.candles = again.candles;
          if (hasBoundaryCandle(again.candles)) delta.recovered++;
        } else if (again.timeout) delta.timeouts++;
        else delta.errors++;
      }
    }
    for (const entry of fetched) {
      if (entry.timeout) delta.timeouts++;
      else if (entry.error) delta.errors++;
      if (!hasBoundaryCandle(entry.candles)) delta.missed = true;
    }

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
    // Confirmation shadow lane settles from the same GBP/USD series at no
    // extra credit cost. Its results feed only its own record.
    const lanePending = rowsOf(await pool.execute(
      `SELECT id, asset, direction, entry_price, expires_at
       FROM binary_forex_confirmation_shadow
       WHERE result IS NULL AND expires_at <= UTC_TIMESTAMP(3)
       ORDER BY expires_at LIMIT 50`).catch(() => [[]]));
    for (const row of lanePending) {
      const series = fetched.find(f => f.pair.pair === row.asset)?.candles;
      const settled = series && settleExact(series, { direction: row.direction,
        entryPrice: row.entry_price, expiresAtMs: new Date(iso(row.expires_at)).getTime() });
      if (!settled) continue;
      await pool.execute(
        'UPDATE binary_forex_confirmation_shadow SET result=?, exit_price=? WHERE id=? AND result IS NULL',
        [settled.result, settled.exit, row.id]).catch(() => {});
    }

    // Two-loss protection must judge THIS boundary on the record as it
    // stands after settlement above, not on the snapshot the cycle took
    // before forex settled: a second delivered forex loss settling in
    // this very run (2026-12-29 08:20Z) otherwise left the next
    // boundary (08:25Z) delivering Frequent + a second signal in what
    // should already have been protection. Refresh after settlement,
    // before any delivery decision; on refresh failure keep the
    // snapshot rather than silencing the feed on a read error.
    if (refreshProtection) {
      try {
        const fresh = await refreshProtection();
        if (fresh) protection = { ...fresh,
          alreadyDeliveredThisBoundary:
            protection?.alreadyDeliveredThisBoundary || 0 };
      } catch { /* snapshot stands; the cycle logs adaptation errors */ }
    }

    // Boundaries to verdict in this run: the target, plus any missing
    // since the previous verdict (same UTC day, market open then), filled
    // from this same fetched series at no extra credit cost. A dropped
    // background check therefore leaves at most a labelled recovered
    // verdict, never a silent hole. The recovery fetch itself is capped:
    // past FOREX_RECOVERY_DAILY_CAP recovered boundaries a day the verdict
    // still lands, but as an explained skip with no upstream call.
    delta.missedBoundaries += gapBoundaries.length;
    delta.recoveredBoundaries += gapFill.length;
    delta.boundariesChecked += gapFill.length;
    delta.pairChecks += gapFill.length * fetched.length;
    if (gapBoundaries.length > gapFill.length) delta.missed = true;

    const evaluateBoundary = (boundaryMs, isRecovery) => {
      const bClock = forexClock(boundaryMs);
      const bSessions = forexSessions(boundaryMs);
      return fetched.filter(entry => pairActiveAt(entry.pair, boundaryMs))
        .map(entry => {
        const { pair, candles, error } = entry;
        const asset = candles && !(isRecovery && recoveryCapSpent && boundaryMs === target)
          ? evaluateForex(pair, candles, boundaryMs / 1000)
          : { pair: pair.pair, kind: 'forex', digits: pair.digits,
              measured: pair.measured, price: null, rsi: null, volRatio: null,
              regime: null, signal: null,
              session: bClock.rollover ? 'rollover' : bSessions.primary ?? 'none',
              sessionLabel: bClock.sessionLabel, rollover: bClock.rollover,
              sessions: bSessions.active, primarySession: bSessions.primary,
              latestCandleCloseAt: null,
              reason: isRecovery && recoveryCapSpent && boundaryMs === target
                ? 'NO TRADE — this boundary\'s original check was dropped and the daily recovery budget is spent, so it is recorded as missed rather than fetched. The next boundary tries again.'
                : `NO TRADE — this window was skipped because ${error}. Crypto already finished its boundary; forex never delays it, and the next boundary tries again.` };
        asset.confirmation = candles ? confirmationReading(candles.filter(c => c.time < boundaryMs / 1000), atr(candles.filter(c => c.time < boundaryMs / 1000), 14)) : null;
        asset.expiryMinutes = FOREX_EXPIRY_MINUTES;
        asset.candleMinutes = FOREX_CANDLE_MINUTES;
        asset.attempts = entry.attempts;
        asset.latePoll = entry.latePoll;
        asset.pollDelaySeconds = Math.round((now() - boundaryMs) / 1000);
        asset.recovered = isRecovery;
        if (asset.signal) {
          asset.signal.attempts = entry.attempts;
          asset.signal.latePoll = entry.latePoll;
          asset.signal.recovered = isRecovery;
          if (isRecovery) asset.signal.reasons = [...asset.signal.reasons,
            'Recovered verdict: this boundary\'s original background check was dropped, so it was evaluated retroactively from the candle series. Entry is still the boundary close, exactly as backtested, but nobody could have taken it live — it measures the rule, not a deliverable entry.'];
        }
        return asset;
      });
    };

    const boundaryRuns = [
      ...gapFill.map(t => ({ at: t, assets: evaluateBoundary(t, true) })),
      { at: target, assets: evaluateBoundary(target, recovery) },
    ];
    const sessions = forexSessions(target);
    const assets = boundaryRuns[boundaryRuns.length - 1].assets;

    // Confirmation shadow lane: GBP/USD only, live target boundary only,
    // never recovered, never rollover, never Telegram. Direction comes
    // from dominant structure and confirmation zones; RSI rides along as
    // one stored feature and decides nothing here.
    const laneAsset = assets.find(a => a.pair === FOREX_LIVE_PAIR);
    const laneReading = laneAsset?.confirmation;
    if (!recovery && laneAsset && !laneAsset.rollover && laneAsset.price != null
        && laneReading?.direction
        && laneReading.score >= CONFIRMATION_SHADOW_MIN_SCORE
        && ['pullback', 'reversal'].includes(laneReading.kind)) {
      await pool.execute(
        `INSERT IGNORE INTO binary_forex_confirmation_shadow
         (asset, direction, entry_price, window_start, created_at, expires_at,
          kind, dominant, score, similarity_band, invalidation, rsi, reasons)
         VALUES (?, ?, ?, ?, UTC_TIMESTAMP(3), ?, ?, ?, ?, ?, ?, ?, ?)`,
        [FOREX_LIVE_PAIR, laneReading.direction, laneAsset.price,
         new Date(target), new Date(target + FOREX_EXPIRY_MINUTES * 60000),
         laneReading.kind, laneReading.dominant, laneReading.score,
         laneReading.similarityBand, laneReading.invalidation,
         laneAsset.rsi ?? null, JSON.stringify(laneReading.reasons || [])])
        .catch(() => {});
    }

    const stored = [];
    for (const run of boundaryRuns) {
      const entryAt = new Date(run.at), expiresAt = new Date(run.at + FOREX_EXPIRY_MINUTES * 60000);
      for (const asset of run.assets) {
        if (!asset.signal) continue;
        const [insert] = await pool.execute(
          `INSERT IGNORE INTO binary_forex_signals
           (asset, direction, entry_price, reasons, window_start, created_at,
            expires_at, rsi, vol_ratio, regime, regime_direction, session,
            setup, sessions, session_tier,
            rollover, measured_win_rate, measured_n)
           VALUES (?, ?, ?, ?, ?, UTC_TIMESTAMP(3), ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [asset.pair, asset.signal.direction, asset.price,
           JSON.stringify(asset.signal.reasons), entryAt, expiresAt,
           asset.rsi, asset.volRatio, asset.signal.regime,
           asset.signal.regimeDirection, asset.session,
           asset.signal.setup, JSON.stringify(asset.sessions || []),
           asset.signal.sessionTier,
           asset.rollover ? 1 : 0, asset.measured.winRate, asset.measured.n]);
        asset.signal.entryAt = entryAt.toISOString();
        asset.signal.expiresAt = expiresAt.toISOString();
        if (!insert?.affectedRows) continue;
        // Telegram delivery (Franklin approved 2026-12-29, overriding the
        // shadow promotion bar by his word). Only the target boundary,
        // never a recovered/gap verdict, never rollover, and only inside
        // the send-age cap — a stale signal is shadow-logged with its
        // reason instead of arriving unenterable. Two-loss protection
        // applies exactly like crypto: Strong only, trigger combos
        // cooled down, max one delivered per boundary across engines.
        const ageMs = now() - run.at;
        let delivery = { sent: 0, attempted: 0, note: null };
        if (asset.pair !== FOREX_LIVE_PAIR)
          delivery.note = asset.pair === 'EUR/GBP'
            ? 'EUR/GBP shadow specialist — shadow-logged, never delivered; GBP/USD is the only live pair'
            : 'USD/JPY shadow only — shadow-logged, never delivered; GBP/USD is the only live pair';
        else if (run.at !== target || asset.recovered)
          delivery.note = 'recovered verdict — shadow-logged, never sent stale';
        else if (asset.rollover)
          delivery.note = 'rollover candidate — logged separately, never sent';
        else if (ageMs > FOREX_SEND_MAX_AGE_MS)
          delivery.note = `stale at send time (${Math.round(ageMs / 1000)}s past the boundary, cap ${FOREX_SEND_MAX_AGE_MS / 1000}s) — shadow-logged, never sent late`;
        else if (protection?.mode === 'protection'
            && asset.signal.tier !== 1)
          delivery.note = 'shadow-logged during two-loss protection — only Strong is delivered';
        else if (protection?.mode === 'protection'
            && (protection.cooldownCombos || [])
              .includes(`${asset.pair}|${asset.signal.direction}`))
          delivery.note = 'trigger combination cooled down during two-loss protection — shadow-logged';
        else if (protection?.mode === 'protection'
            && (protection.alreadyDeliveredThisBoundary || 0)
              + stored.filter(x => x.telegramSent > 0).length >= 1)
          delivery.note = 'one delivered signal per boundary during protection — shadow-logged';
        else if (!deliver)
          delivery.note = 'no delivery channel configured — shadow-logged';
        else {
          try {
            delivery = await deliver({ pair: asset.pair,
              direction: asset.signal.direction, tier: asset.signal.tier,
              tierName: asset.signal.tierName,
              indicator: asset.signal.indicator, rsi: asset.rsi,
              volRatio: asset.volRatio, price: asset.price,
              measured: asset.measured,
              belowBreakEven: asset.signal.belowBreakEven,
              entryAt: entryAt.toISOString(),
              expiresAt: expiresAt.toISOString(),
              ageSeconds: Math.round(ageMs / 1000) });
          } catch (error) {
            delivery = { sent: 0, attempted: 0,
              note: `Telegram delivery failed (${error.code || 'internal'})` };
          }
          if (!delivery.note && !delivery.sent)
            delivery.note = delivery.attempted
              ? 'Telegram send failed — shadow-logged'
              : 'switch off or no linked chat — shadow-logged';
        }
        asset.signal.delivered = delivery.sent > 0;
        asset.signal.telegramSent = delivery.sent || 0;
        asset.signal.deliveryNote = delivery.note;
        await pool.execute(
          `UPDATE binary_forex_signals
           SET delivered=?, telegram_sent=?, delivery_age_seconds=?,
               delivery_note=?, telegram_delivered_at=?
           WHERE asset=? AND window_start=? AND setup=?`,
          [delivery.sent > 0 ? 1 : 0, delivery.sent || 0,
           Math.round(ageMs / 1000),
           delivery.note ? String(delivery.note).slice(0, 255) : null,
           delivery.sent > 0 ? new Date(now()) : null,
           asset.pair, entryAt, asset.signal.setup])
          .catch(() => {});
        stored.push({ pair: asset.pair, executionRole: forexExecutionRole(asset.pair),
          direction: asset.signal.direction, rollover: asset.rollover,
          tier: asset.signal.tier, tierName: asset.signal.tierName,
          rsi: asset.rsi, recovered: Boolean(asset.recovered),
          confidencePercent: asset.measured.winRate, measured: asset.measured,
          entryAt: entryAt.toISOString(), expiresAt: expiresAt.toISOString(),
          delivered: delivery.sent > 0, telegramSent: delivery.sent || 0,
          telegramAttempted: delivery.attempted || 0,
          deliveryAgeSeconds: Math.round(ageMs / 1000),
          deliveryNote: delivery.note,
          shadow: !(delivery.sent > 0) });
      }
    }

    // Re-read before writing: a concurrent boundary may have landed while
    // this run slept and fetched. Merging from the stale summary read at
    // the start is how a landed verdict gets overwritten out of history,
    // so health and history merge from the freshest summary, and a newer
    // headline verdict is never regressed by an older recovery.
    const fresh = await pool.execute(
      'SELECT summary FROM binary_forex_state WHERE id = 1')
      .then(result => parseSummary(rowsOf(result)[0]))
      .catch(() => null);
    const mergeBase = fresh?.boundaryAt
      && Date.parse(fresh.boundaryAt) > Date.parse(previous?.boundaryAt || 0)
      ? fresh : previous;
    const summary = { ...base, state: clock.rollover ? 'rollover' : 'active',
      recovered: recovery, stored, settledCount, assets,
      feedHealth: mergeFeedHealth(mergeBase?.feedHealth, base.boundaryAt, delta) };
    // The verdict ring buffer rides in the same summary. A summary written
    // before the buffer existed still holds its own boundary's assets, so
    // the list starts from real data rather than empty.
    let history = mergeBase?.verdictHistory
      ?? (mergeBase?.boundaryAt && mergeBase?.assets?.length
        ? [verdictEntry(mergeBase)] : null);
    for (const run of boundaryRuns) {
      const runClock = forexClock(run.at);
      history = mergeVerdictHistory(history, {
        boundaryAt: new Date(run.at).toISOString(),
        checkedAt: base.checkedAt,
        session: runClock.rollover ? 'rollover'
          : forexSessions(run.at).primary ?? 'none',
        recovered: run.at !== target || recovery,
        pollDelaySeconds: Math.round((now() - run.at) / 1000),
        assets: run.assets });
    }
    summary.verdictHistory = history;
    if (mergeBase?.boundaryAt
        && Date.parse(mergeBase.boundaryAt) > target) {
      // A newer verdict already headlines the page; this recovery only
      // fills its hole in history and health.
      summary.boundaryAt = mergeBase.boundaryAt;
      summary.checkedAt = mergeBase.checkedAt;
      summary.state = mergeBase.state;
      summary.assets = mergeBase.assets;
      summary.recovered = Boolean(mergeBase.recovered);
    }
    await pool.execute(
      `INSERT INTO binary_forex_state (id, summary, updated_at)
       VALUES (1, ?, UTC_TIMESTAMP(3))
       ON DUPLICATE KEY UPDATE summary=VALUES(summary), updated_at=UTC_TIMESTAMP(3)`,
      [JSON.stringify(summary)])
      .catch(error => console.warn('Forex state write failed:', error.code || 'internal'));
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
    criteria: `Franklin approved Telegram delivery on 2026-12-29, overriding the original promotion bar (${needed} settled above the 55.6% break-even) by his word after being told the forward record was 45-45 (50%). Delivery runs behind his on/off switch with a ${FOREX_SEND_MAX_AGE_MS / 1000}-second send-age cap; stale, recovered, rollover and protection-blocked signals stay shadow-logged. The settled count above is now measurement, not a gate.` };
}

// Legacy Strong rows carry the pre-tier setup id; they are Tier 1.
export const tierOfSetup = setup =>
  setup === 'forex-fade-1m-t2' ? 2 : setup === 'forex-fade-1m-t3' ? 3 : 1;

export async function loadForexSettledRows(pool) {
  await createForexTables(pool);
  return rowsOf(await pool.execute(
    `SELECT asset, direction, result, setup, rollover, delivered, expires_at
     FROM binary_forex_signals WHERE result IS NOT NULL ORDER BY expires_at DESC`));
}


export function confirmationShadowRecord(rows = [], nowMs = Date.now()) {
  const ordered = [...rows].sort((a, b) =>
    new Date(a.window_start).getTime() - new Date(b.window_start).getTime());
  const settled = ordered.filter(r => r.result);
  const record = forexTally(settled);
  let maxLossChain = 0, chain = 0;
  for (const row of settled) {
    chain = row.result === 'lost' ? chain + 1 : 0;
    maxLossChain = Math.max(maxLossChain, chain);
  }
  const grossProfit = record.won * 0.8, grossLoss = record.lost;
  const group = key => Object.fromEntries(
    [...new Set(settled.map(r => r[key]).filter(Boolean))].sort().map(value => {
      const part = settled.filter(r => r[key] === value);
      const tally = forexTally(part);
      return [value, { n: tally.n, won: tally.won, lost: tally.lost,
        winRate: tally.winRate }];
    }));
  const firstAt = ordered.length ? new Date(ordered[0].window_start).getTime() : null;
  const spanDays = firstAt == null ? null
    : Math.max(1, (nowMs - firstAt) / DAY_MS);
  const latest = ordered[ordered.length - 1] || null;
  return {
    setup: CONFIRMATION_SHADOW_SETUP,
    asset: FOREX_LIVE_PAIR,
    expiryMinutes: FOREX_EXPIRY_MINUTES,
    record, pending: ordered.length - settled.length,
    profitFactor: grossLoss ? Math.round((grossProfit / grossLoss) * 1000) / 1000 : null,
    netUnits: Math.round((grossProfit - grossLoss) * 10) / 10,
    maxLossChain, currentLossChain: chain,
    frequencyPerDay: spanDays ? Math.round((ordered.length / spanDays) * 100) / 100 : null,
    byKind: group('kind'), byBand: group('similarity_band'),
    promotion: { settled: record.n, needed: 200,
      breakEvenWinRate: 55.6, targetWinRate: 80,
      ready: record.n >= 200 && (record.winRate ?? 0) > 55.6 },
    latest: latest ? { direction: latest.direction, kind: latest.kind,
      dominant: latest.dominant, score: latest.score,
      similarityBand: latest.similarity_band, result: latest.result,
      windowStart: iso(latest.window_start),
      expiresAt: iso(latest.expires_at) } : null,
    note: 'Shadow only. Dominant direction, confirmation zones, pullback or break and retest entry, invalidation and imperfection tolerance decide this lane. RSI is one stored feature only. It does not gate Telegram, never sends, and needs 200 settled forward trades above 55.6% break even plus Franklin decision before any promotion. Naive confirmation entries measured 47.98% at 5 minute expiry over about 5,500 in walk forward work, and the target remains 80%.',
  };
}

export async function readForexState(pool, { now = Date.now,
    apiKey = process.env.TWELVEDATA_API_KEY } = {}) {
  const clock = forexClock(now());
  const state = !apiKey ? 'awaiting-feed' : !clock.open ? 'closed'
    : clock.rollover ? 'rollover' : 'active';
  let settled = [], history = [], telegramHistoryCount = 0, last = null, pending = 0;
  let confirmationRows = [];
  try {
    await createForexTables(pool);
    settled = rowsOf(await pool.execute(
      `SELECT asset, direction, result, session, sessions, session_tier, setup, rollover, delivered, telegram_sent, delivery_age_seconds, delivery_note, expires_at
       FROM binary_forex_signals WHERE result IS NOT NULL ORDER BY expires_at DESC`));
    history = rowsOf(await pool.execute(
      `SELECT asset, direction, entry_price, exit_price, window_start,
              expires_at, result, rsi, setup, rollover, delivered,
              telegram_sent, delivery_age_seconds, telegram_delivered_at,
              measured_win_rate, measured_n
       FROM binary_forex_signals
       WHERE delivered = 1 AND telegram_sent > 0
       ORDER BY COALESCE(telegram_delivered_at, window_start) DESC
       LIMIT 50`));
    telegramHistoryCount = rowsOf(await pool.execute(
      `SELECT COUNT(*) AS telegram_n FROM binary_forex_signals
       WHERE delivered = 1 AND telegram_sent > 0`))[0]?.telegram_n || 0;
    pending = rowsOf(await pool.execute(
      'SELECT COUNT(*) AS n FROM binary_forex_signals WHERE result IS NULL'))[0]?.n || 0;
    confirmationRows = rowsOf(await pool.execute(
      `SELECT asset, direction, entry_price, exit_price, window_start,
              expires_at, result, kind, dominant, score, similarity_band,
              invalidation, rsi
       FROM binary_forex_confirmation_shadow
       ORDER BY window_start DESC LIMIT 500`).catch(() => [[]]));
    const row = rowsOf(await pool.execute(
      'SELECT summary, updated_at FROM binary_forex_state WHERE id = 1'))[0];
    last = row ? (typeof row.summary === 'string' ? JSON.parse(row.summary) : row.summary) : null;
  } catch { /* tables arrive with the first cycle; the page still renders */ }

  const countedAll = settled.filter(r => !Number(r.rollover));
  const counted = countedAll.filter(r => r.asset === FOREX_LIVE_PAIR);
  const rolloverRows = settled.filter(r => Number(r.rollover) && r.asset === FOREX_LIVE_PAIR);
  const record = forexTally(counted);
  // Last boundary's readings always survive, labelled with their age. This
  // used to blank everything past 15 minutes so a Friday snapshot couldn't
  // pose as Monday's market, but a missed scheduler stretch — or a weekend
  // — then showed empty cards with no explanation, which reads as broken.
  // The page now gets the readings plus `stale` and the timestamps, and it
  // says plainly when they're from.
  const readingsAgeMs = last?.boundaryAt ? now() - Date.parse(last.boundaryAt) : null;
  const stale = readingsAgeMs == null ? null
    : readingsAgeMs >= FOREX_STALE_AFTER_MINUTES * 60000 || !clock.open;
  const pairView = pair => {
    const seen = last ? (last.assets || []).find(a => a.pair === pair.pair) : null;
    return { pair: pair.pair, executionRole: forexExecutionRole(pair.pair), digits: pair.digits, measured: pair.measured,
      tiers: pair.tiers.map((m, i) => ({ tier: i + 1,
        name: FOREX_TIERS[i].name, indicator: FOREX_TIERS[i].indicator,
        rsiLabel: FOREX_TIERS[i].rsiLabel, measured: m,
        belowBreakEven: m.winRate < BREAK_EVEN * 100,
        record: forexTally(countedAll.filter(r => r.asset === pair.pair
          && tierOfSetup(r.setup) === i + 1)) })),
      belowBreakEven: pair.measured.winRate < BREAK_EVEN * 100,
      typicalMovePips: pair.typicalMovePips,
      record: forexTally(countedAll.filter(r => r.asset === pair.pair)),
      price: seen?.price ?? null, rsi: seen?.rsi ?? null,
      volRatio: seen?.volRatio ?? null, regime: seen?.regime ?? null,
      candleCloseAt: seen?.candleCloseAt ?? null,
      signal: seen?.signal ?? null,
      suppressed: Boolean(seen?.suppressed),
      suppressedDirection: seen?.suppressedDirection ?? null,
      windowed: Boolean(pair.pollWindow),
      attempts: seen?.attempts ?? null, latePoll: Boolean(seen?.latePoll),
      latestCandleCloseAt: seen?.latestCandleCloseAt ?? null,
      reason: seen?.reason ?? null };
  };
  // Sessions are internal decision intelligence, never displayed
  // (Franklin, 2026-12-22): no session names, labels, splits or tiers
  // leave this read model, in the stats API or anywhere else.
  const deliveredRows = counted.filter(r => Number(r.delivered));
  // Franklin facing history is Telegram delivered only. Shadow,
  // suppressed, stale, recovered, rollover and protection blocked rows
  // never enter this list. Historical delivered forex pairs remain
  // visible because they actually arrived on Telegram, while new live
  // delivery remains GBP/USD only.
  const telegramHistory = history.map(h => {
    const tier = tierOfSetup(h.setup);
    const windowStart = iso(h.window_start);
    const expiresAt = iso(h.expires_at);
    const deliveredAt = h.telegram_delivered_at
      ? iso(h.telegram_delivered_at)
      : new Date(Date.parse(windowStart)
        + Number(h.delivery_age_seconds || 0) * 1000).toISOString();
    return {
      asset: h.asset, pair: h.asset, direction: h.direction,
      tier, tierName: FOREX_TIERS[tier - 1]?.name || 'Strong',
      technique: h.setup, setup: h.setup,
      entryPrice: h.entry_price == null ? null : Number(h.entry_price),
      exitPrice: h.exit_price == null ? null : Number(h.exit_price),
      entry_price: h.entry_price, exit_price: h.exit_price,
      windowStart, window_start: windowStart,
      expiresAt, expires_at: expiresAt,
      expiryMinutes: Math.max(0, Math.round(
        (Date.parse(expiresAt) - Date.parse(windowStart)) / 60000)),
      deliveredAt, telegramDeliveredAt: deliveredAt,
      delivered: true, telegramSent: Number(h.telegram_sent) || 0,
      telegram_sent: Number(h.telegram_sent) || 0,
      deliveryAgeSeconds: h.delivery_age_seconds == null
        ? null : Number(h.delivery_age_seconds),
      result: h.result, rsi: h.rsi,
      measuredWinRate: h.measured_win_rate == null
        ? null : Number(h.measured_win_rate),
      measured_win_rate: h.measured_win_rate,
      units: h.result === 'won' ? ASSUMED_PAYOUT
        : h.result === 'lost' ? -1 : h.result === 'draw' ? 0 : null,
    };
  });
  return {
    state, reopensAt: clock.reopensAt, holiday: clock.holiday ?? null,
    closedReason: clock.closedReason ?? null, shadow: false,
    livePair: FOREX_LIVE_PAIR, deliveryPairs: [FOREX_LIVE_PAIR],
    shadowPairs: [...FOREX_SHADOW_PAIRS],
    executionFocus: 'GBP/USD only for live delivery, protection and headline reporting. EUR/GBP is a shadow specialist. USD/JPY is shadow only.',
    deliveryApprovedAt: '2026-12-29',
    sendMaxAgeSeconds: FOREX_SEND_MAX_AGE_MS / 1000,
    deliveredRecord: forexTally(deliveredRows),
    shadowRecord: forexTally(counted.filter(r => !Number(r.delivered))),
    breakEven: Number((BREAK_EVEN * 100).toFixed(1)),
    pairs: FOREX_PAIRS.map(pairView),
    tiers: FOREX_TIERS.map(t => ({ tier: t.tier, name: t.name,
      setup: t.setup, rsiLabel: t.rsiLabel, indicator: t.indicator })),
    record, pending: Number(pending) || 0,
    // Forward records split the way the engine now decides: by primary
    // session (legacy 'asian' rows keep their own bucket rather than
    // being relabelled) and by session tier. Rows stored before tiering
    // existed are 'pre-tier', never quietly counted as standard.
    byTier: Object.fromEntries(FOREX_TIERS.map(t => [t.tier, {
      ...forexTally(counted.filter(r => tierOfSetup(r.setup) === t.tier)),
      promotion: promotionState(forexTally(counted
        .filter(r => tierOfSetup(r.setup) === t.tier))) }])),
    rolloverLog: { ...forexTally(rolloverRows),
      note: 'Rollover candidates (22:00–24:00 UTC) logged under a pre-registered flag, settled separately and kept out of the record above. The backtest showed 64.1% there, and spread widening is exactly why nobody should trust it yet.' },
    promotion: promotionState(record),
    rejected: FOREX_REJECTED, otcNote: FOREX_OTC_NOTE,
    gates: FOREX_GATES, expected: FOREX_EXPECTED, sampleNote: FOREX_SAMPLE_NOTE,
    lastBoundaryAt: last?.boundaryAt ?? null,
    checkedAt: last?.checkedAt ?? null,
    // The planned delay the countdown targets (boundary at :00, poll at
    // :50, one bounded retry at +80s for an unpublished candle), kept
    // apart from how late the last poll actually ran — a late scheduler
    // ping shouldn't move the next boundary's expectation.
    pollDelaySeconds: FOREX_POLL_DELAY_MS / 1000,
    retryDelaySeconds: FOREX_RETRY_DELAY_MS / 1000,
    retryDailyCap: FOREX_RETRY_DAILY_CAP,
    feedHealth: last?.feedHealth
      ? { ...emptyFeedHealth(last.feedHealth.dayUtc), ...last.feedHealth }
      : null,
    lastPollDelaySeconds: last?.pollDelaySeconds ?? null,
    stale, staleAfterMinutes: FOREX_STALE_AFTER_MINUTES,
    readingsAgeSeconds: readingsAgeMs == null ? null
      : Math.max(0, Math.round(readingsAgeMs / 1000)),
    verdictHistory: (Array.isArray(last?.verdictHistory) && last.verdictHistory.length
      ? last.verdictHistory.filter(v => v?.boundaryAt && Array.isArray(v.pairs))
      : last?.boundaryAt && last?.assets?.length ? [verdictEntry(last)] : [])
      .map(v => ({ boundaryAt: v.boundaryAt, checkedAt: v.checkedAt,
        recovered: Boolean(v.recovered),
        pollDelaySeconds: v.pollDelaySeconds ?? null,
        pairs: v.pairs.map(({ sessionTier, sessions, ...pair }) => pair) })),
    feedNote: state === 'awaiting-feed'
      ? 'Built, tested and waiting for its data feed. Once the Twelve Data key is in Vercel and the site has redeployed, the next 5-minute boundary starts checking on its own; Telegram delivery still follows Franklin\'s on/off switch.'
      : state === 'closed'
        ? `The forex market is closed (${clock.closedReason || 'weekend closure'}, Friday 22:00 to Sunday 22:00 UTC plus Christmas, New Year and Good Friday holiday closures from 22:00 UTC the evening before). No stale signals, no closed market confidence.`
        : state === 'rollover'
          ? 'Daily rollover right now (22:00–24:00 UTC). Candidates get logged under the rollover flag, but nothing counts toward the record.'
          : `Telegram delivery approved by Franklin on 2026-12-29, behind his on/off switch. Twelve Data publishes a closed forex candle late (first seen 17-40 seconds after the close), so the engine polls 35 seconds past each 5-minute boundary and retries once at +50 seconds only for a pair whose candle is still unpublished (capped at ${FOREX_RETRY_DAILY_CAP} retry credits a day, inside the free budget while shadow pairs continue to be measured). A signal older than ${FOREX_SEND_MAX_AGE_MS / 1000} seconds at send time is shadow-logged, never sent stale — entering a minute late measured 50.5-52.5% pooled.`, 
    telegramHistoryCount: Number(telegramHistoryCount) || 0,
    confirmationShadow: confirmationShadowRecord(confirmationRows, now()),
    telegramHistory,
    history: telegramHistory,
  };
}
