// Binary Expert Trader engine, rebuilt 2026-12-19 around measured evidence
// (docs/binary-trader-rebuild.md). One proven setup, exactly as backtested:
//
//   Fade extremes — at a 5-minute candle boundary, on closed 1-minute
//   candles, 1-minute RSI(14) <= 25 is a CALL and >= 75 is a PUT, but only
//   while volatility is expanding (ATR(14) / ATR(60) > 1.2).
//
// That rule won 59.2% in an unseen 60-day holdout and 59.3% in the main
// 60 days (n=2,129 decisive, Coinbase spot). Capped at the two most extreme
// assets per window — the correlation limit this engine applies — the same
// pooled data gives 59.6% (994W-675L, 15 draws, ~14 signals/day). The old
// confluence engine won 46.1% over 8,464 signals in the same replay, so
// trend continuation, breakout chasing, candlestick-pattern following, the
// blended vote score, its fake "confidence" and the last-10 adaptive gate
// are all gone. Support/resistance and pattern machinery were tested too
// and added nothing, so they are not coming back as decoration.
//
// The displayed probability is the measured bucket rate rounded down (59%),
// not a vote count. 80% was not reachable at any useful frequency: the
// strictest filter combination hit 80.0% on 15 trades, which is noise.

export const FADE_EXTREMES = Object.freeze({
  id: 'rsi-fade-expanding-vol',
  name: 'Fade extremes',
  description: 'RSI(14) ≤25 CALL / ≥75 PUT on closed 1-minute candles at a 5-minute boundary, only while ATR(14)/ATR(60) > 1.2, at most the two most extreme assets per window.',
  rsiLow: 25,
  rsiHigh: 75,
  volRatioMin: 1.2,          // strictly greater, as backtested
  maxPerWindow: 2,
  calibratedProbability: 0.59, // measured 59.6% capped, shown rounded down
  backtest: Object.freeze({
    venue: 'Coinbase spot, BTC/ETH/SOL/XRP, 1-minute candles',
    holdout: { winRate: 59.2, n: 1110, note: '60 days nobody had seen when the rule was chosen' },
    main: { winRate: 59.3, n: 1019 },
    pooledUncapped: { winRate: 59.2, n: 2129, ci: '57.1–61.3%' },
    pooledCappedTwoPerWindow: { winRate: 59.6, won: 994, lost: 675, draws: 15, perDay: 14 },
    oldEngine: { winRate: 46.1, n: 8464 },
    strictestFilter: '80.0% on 15 trades — noise, not a system',
    oneMinuteLate: 'acting a full minute late drops the rate to about 54%',
  }),
});

// Expectancy replaces the old 70% confidence floor. At an 80% payout the
// break-even win rate is 1/1.8 = 55.6%; a setup may only signal while its
// measured probability clears that. The setup is fixed, so this gate is a
// statement about the setup, never about how strongly indicators agree.
export const ASSUMED_PAYOUT = 0.8;
export const BREAK_EVEN = 1 / (1 + ASSUMED_PAYOUT); // 0.5556
export const expectancyPerUnit = (p = FADE_EXTREMES.calibratedProbability) =>
  Number((p * ASSUMED_PAYOUT - (1 - p)).toFixed(3));

// --- Indicators, byte-for-byte the definitions the backtest used ---------
// RSI: Wilder smoothing seeded on the first 14 closes, then Math.round —
// the backtest read analyze()'s rounded rsi, so the rule thresholds apply
// to the rounded number. ATR: simple mean of the last `period` true ranges.
// volRatio rounded to 3 decimals before comparing with 1.2.
export function rsi(closes, period = 14) {
  if (closes.length <= period) return null;
  let gains = 0, losses = 0;
  for (let i = 1; i <= period; i++) {
    const diff = closes[i] - closes[i - 1];
    if (diff > 0) gains += diff; else losses -= diff;
  }
  gains /= period; losses /= period;
  for (let i = period + 1; i < closes.length; i++) {
    const diff = closes[i] - closes[i - 1];
    gains = (gains * (period - 1) + Math.max(diff, 0)) / period;
    losses = (losses * (period - 1) + Math.max(-diff, 0)) / period;
  }
  return losses ? 100 - 100 / (1 + gains / losses) : 100;
}

const sma = values => values.reduce((a, b) => a + b, 0) / values.length;
export function atr(candles, period = 14) {
  const ranges = candles.slice(1).map((c, i) => Math.max(
    c.high - c.low, Math.abs(c.high - candles[i].close), Math.abs(c.low - candles[i].close)));
  return ranges.length ? sma(ranges.slice(-period)) : 0;
}

export const WINDOW_CANDLES = 180; // trailing candles the backtest evaluated

// Evaluate one asset for one exact boundary. `boundarySec` is the entry
// time in epoch seconds and must sit on a 5-minute boundary; the signal
// candle is the one that CLOSES there (starts boundary-60). The backtest
// skipped any point whose exact candles didn't exist, and live does the
// same: a stale, gappy, degenerate or still-forming series is NO TRADE
// with the reason, never a signal built on a neighbour candle.
export function analyzeFade(candles, boundarySec) {
  const no = reason => ({ signal: null, reason, price: null, rsi: null, volRatio: null });
  if (boundarySec % 300 !== 0) return no('NO TRADE — not a 5-minute boundary. Waiting.');
  const byTime = new Map((candles || [])
    .filter(c => [c.open, c.high, c.low, c.close].every(Number.isFinite))
    .map(c => [c.time, c]));
  const signalCandle = byTime.get(boundarySec - 60);
  if (!signalCandle) {
    const latest = byTime.size ? Math.max(...byTime.keys()) : 0;
    return no(latest
      ? `NO TRADE — the candle closing at this boundary hasn't been published (latest close ${Math.round((boundarySec - (latest + 60)) / 60)} min before it). Stale data never signals.`
      : 'NO TRADE — no candles from the feed. Waiting.');
  }
  const trailing = [...byTime.values()]
    .filter(c => c.time <= boundarySec - 60)
    .sort((a, b) => a.time - b.time)
    .slice(-WINDOW_CANDLES);
  if (trailing.length < WINDOW_CANDLES)
    return no(`NO TRADE — only ${trailing.length} closed candles available, the backtested rule needs ${WINDOW_CANDLES}. Waiting.`);
  // Same gap guard as the backtest: 180 one-minute candles spanning more
  // than 190 minutes means an outage stretched the window.
  if (trailing.at(-1).time - trailing[0].time > 190 * 60)
    return no('NO TRADE — gaps in the candle history stretch the 180-candle window. Waiting for a clean series.');
  // Yahoo's EUR/GBP/AUD series were degenerate (open=high=low=close on
  // every candle). Those assets are dropped, and this guard keeps any
  // future feed honest too.
  const degenerate = trailing.filter(c => c.open === c.high && c.high === c.low && c.low === c.close).length;
  if (degenerate > trailing.length / 2)
    return no('NO TRADE — this feed returns degenerate candles (open = high = low = close), so there is no real price action to measure.');

  const closes = trailing.map(c => c.close);
  const price = signalCandle.close; // entry = close of the signal candle
  const strength = Math.round(rsi(closes));
  const atr14 = atr(trailing, 14), atr60 = atr(trailing, 60);
  const volRatio = atr60 ? Number((atr14 / atr60).toFixed(3)) : null;
  const base = { price, rsi: strength, volRatio, atr: atr14,
    candleCloseAt: new Date(boundarySec * 1000).toISOString() };

  const direction = strength <= FADE_EXTREMES.rsiLow ? 'CALL'
    : strength >= FADE_EXTREMES.rsiHigh ? 'PUT' : null;
  if (!direction)
    return { ...base, signal: null,
      reason: `NO TRADE — RSI ${strength} isn't extreme (needs ≤${FADE_EXTREMES.rsiLow} for a CALL or ≥${FADE_EXTREMES.rsiHigh} for a PUT). Waiting.` };
  if (!(volRatio > FADE_EXTREMES.volRatioMin))
    return { ...base, signal: null,
      reason: `NO TRADE — RSI ${strength} is extreme, but volatility isn't expanding (ATR14/ATR60 = ${volRatio ?? '—'}, needs > ${FADE_EXTREMES.volRatioMin}). The backtest only earned its rate with that condition. Waiting.` };
  if (FADE_EXTREMES.calibratedProbability <= BREAK_EVEN)
    return { ...base, signal: null, reason: 'NO TRADE — measured probability no longer clears break-even.' };

  return { ...base, signal: {
    direction,
    setup: FADE_EXTREMES.id,
    setupName: FADE_EXTREMES.name,
    probability: FADE_EXTREMES.calibratedProbability,
    confidence: Math.round(FADE_EXTREMES.calibratedProbability * 100), // legacy column, calibrated value
    extremity: Math.abs(strength - 50),
    reasons: [
      `Setup: ${FADE_EXTREMES.name} — RSI(14) ${strength} ${direction === 'CALL' ? 'at or below 25, so price has fallen too far too fast' : 'at or above 75, so price has run too far too fast'}`,
      `Volatility expanding: ATR(14)/ATR(60) = ${volRatio} (> 1.2), the condition the backtest required`,
      `Measured rate for this setup: 59.6% over 1,669 decisive backtested trades on Coinbase spot (shown as 59%). Break-even at an 80% payout is 55.6%`,
    ],
  }, reason: null };
}

// Correlation limit: four crypto assets often go extreme in the same move,
// and taking all of them produced 16 losses in a row in the backtest. Keep
// the two most extreme (by |RSI-50|, the backtest's ranking); the rest are
// labelled, not silently dropped.
export function limitPerWindow(evaluated) {
  const firing = evaluated.filter(a => a.signal)
    .sort((a, b) => b.signal.extremity - a.signal.extremity);
  for (const asset of firing.slice(FADE_EXTREMES.maxPerWindow)) {
    asset.reason = `NO TRADE — ${asset.signal.direction} setup qualified (RSI ${asset.rsi}), but ${firing.length} correlated assets went extreme in the same window and only the ${FADE_EXTREMES.maxPerWindow} most extreme are taken. Taking every clustered signal is how the backtest lost 16 in a row.`;
    asset.signal = null;
    asset.clustered = true;
  }
  return evaluated;
}

// Exact settlement: the candle that closes at expiry (starts expiry-60),
// and nothing else. A missing candle means the trade stays pending — the
// old "covering candle or latest candle" fallback graded trades up to
// hours late, or against Friday's close on a Saturday. Exit is rounded to
// the stored DECIMAL(24,8) precision before comparing, so an identical
// price is a draw rather than a rounding-direction win.
export function settleExact(candles, { direction, entryPrice, expiresAtMs }) {
  const expirySec = Math.round(expiresAtMs / 1000);
  const candle = (candles || []).find(c => c.time === expirySec - 60);
  if (!candle || !Number.isFinite(candle.close)) return null;
  const exit = Number(candle.close.toFixed(8));
  const entry = Number(Number(entryPrice).toFixed(8));
  return { exit, result: exit === entry ? 'draw'
    : (direction === 'CALL') === (exit > entry) ? 'won' : 'lost' };
}
