// Binary Expert Trader engine: 1-minute tiered fade with regime labels
// (2026-12-19, docs/binary-trader-1m-tiered.md). Franklin asked for a
// regime-switching system — trend pullbacks in a trend, range swings in a
// range, signals every minute — and 120 days of Coinbase 1-minute candles
// said no, on large samples: the best trend pullback won 50.3% in train
// and 49.9% in holdout, the range RSI fade went 49.7% / 54.1% (a swing
// that large is noise, not an edge), the combined regime system managed
// 50.0% / 52.1%, and a loose version produced 592 signals a day at about
// 51%. Break-even at an 80% payout is 55.6%, so none of that ships as a
// trade signal. The regime classifier itself is still useful, so it ships
// as what it actually is: a display label that describes the market. It
// never gates anything, because gating on it didn't improve holdout.
//
// What the data does support is narrower. The fade-extremes rule, judged
// at 1-minute expiry, only keeps its edge when it fires exactly at a
// 5-minute candle boundary (57.8% train / 57.5% holdout). The identical
// rule evaluated every minute dilutes to 53.3% / 55.2%, below break-even,
// so frequency can't come from evaluating more often. It comes from
// loosening the RSI threshold at boundaries, in labelled tiers, and the
// extra tiers are honestly worse:
//
//   Tier 1 Strong    RSI ≤25/≥75   57.6% pooled (n=2,116), ~18/day
//   Tier 2 Standard  RSI 26–30/70–74 adds 54.8% (n=2,000), 35/day total
//   Tier 3 Frequent  RSI 31–35/65–69 adds 54.4% (n=3,110), 61/day total
//
// The two-per-window correlation cap trims those totals to roughly 14,
// 27 and 46 a day. Tiers 2 and 3 sit below 55.6% break-even at an 80%
// payout — they'd need roughly an 85%+ payout, or the 2-minute expiry
// the backtest preferred for every tier — and the page, the signal card
// and Telegram all say so instead of hiding it in a blended rate.
// Displayed probabilities are the measured rates rounded down (57/54/54),
// never a confidence score.

export const FADE_1M_TIERS = Object.freeze([
  Object.freeze({
    tier: 1, id: 'fade-1m-t1', name: 'Strong',
    rsiLabel: 'RSI ≤25 CALL / ≥75 PUT',
    calibratedProbability: 0.57,
    indicator: Object.freeze({ colorName: 'deep green', fill: '#14532d', text: '#ffffff', border: '#166534', emoji: '🟢' }),
    measured: Object.freeze({ winRate: 57.6, n: 2116, ci: '55.1–60.1%',
      train: 57.8, holdout: 57.5 }),
    regimeCells: Object.freeze({ trendExtension: Object.freeze({ winRate: 57.7, n: 1564, train: 58.9, holdout: 56.5 }),
      other: Object.freeze({ winRate: 57.2, n: 552, train: 54.4, holdout: 60.1 }) }),
    addedPerDay: 18, cumulativePerDay: 18, cappedCumulativePerDay: 14,
    twoMinuteWinRate: 58.5,
  }),
  Object.freeze({
    tier: 2, id: 'fade-1m-t2', name: 'Standard',
    rsiLabel: 'RSI 26–30 CALL / 70–74 PUT',
    calibratedProbability: 0.54,
    indicator: Object.freeze({ colorName: 'light green-yellow', fill: '#bef264', text: '#1a2e05', border: '#84cc16', emoji: '🟢🟡' }),
    measured: Object.freeze({ winRate: 54.8, n: 2000, ci: '51.8–57.7%',
      train: 54.2, holdout: 55.4 }),
    regimeCells: Object.freeze({ trendExtension: Object.freeze({ winRate: 56.9, n: 1014, train: 54.2, holdout: 59.4 }),
      other: Object.freeze({ winRate: 52.6, n: 986, train: 54.2, holdout: 51.1 }) }),
    addedPerDay: 17, cumulativePerDay: 35, cappedCumulativePerDay: 27,
    twoMinuteWinRate: 57.9,
  }),
  Object.freeze({
    tier: 3, id: 'fade-1m-t3', name: 'Frequent',
    rsiLabel: 'RSI 31–35 CALL / 65–69 PUT',
    calibratedProbability: 0.54,
    indicator: Object.freeze({ colorName: 'yellow', fill: '#fde047', text: '#422006', border: '#eab308', emoji: '🟡' }),
    measured: Object.freeze({ winRate: 54.4, n: 3110, ci: '52.3–56.5%',
      train: 55.6, holdout: 53.2 }),
    regimeCells: Object.freeze({ trendExtension: Object.freeze({ winRate: 56.1, n: 1135, train: 57.1, holdout: 55.2 }),
      other: Object.freeze({ winRate: 53.5, n: 1975, train: 54.8, holdout: 52.0 }) }),
    addedPerDay: 26, cumulativePerDay: 61, cappedCumulativePerDay: 46,
    twoMinuteWinRate: 55.2,
  }),
]);
export const FADE_1M_SETUP_IDS = Object.freeze(FADE_1M_TIERS.map(t => t.id));

// Second technique (2026-12-22): trend-extension snapback on Bollinger
// location, not RSI. In a confirmed trend, a boundary close at least 2
// standard deviations from the 20-minute mean in the trend direction is
// faded for 1 minute. It only fires when no RSI fade tier fires, so the
// measured population is the incremental one: 61.2% train (n=672),
// 56.0% holdout (n=561), 58.8% pooled (n=1,233), ~10/day uncapped, and
// 65.1% (n=43) on the fresh 2026-12-18..22 check. Trend continuation
// was tested at the same boundaries and rejected on large samples:
// pullback-to-EMA21 resumption 40.1%/53.3%, impulse continuation
// 39.5%/45.9%, prior-5-minute breakout 31.1% fresh, RSI midline reset
// 41.1%/51.4%. At a 5-minute boundary the next minute snaps back; it
// does not continue. Suppressing counter-trend fades was also rejected:
// they are the best cell in every tier (see regimeCells).
export const TREND_EXTENSION = Object.freeze({
  id: 'trend-extension-bollinger', name: 'Trend-extension snapback',
  tier: 1, tierName: 'Trend extension',
  calibratedProbability: 0.58,
  indicator: Object.freeze({ colorName: 'blue', fill: '#1d4ed8', text: '#ffffff', border: '#1e40af', emoji: '🔵' }),
  measured: Object.freeze({ winRate: 58.8, n: 1233, train: 61.2, holdout: 56.0 }),
  addedPerDay: 10,
});
export const CRYPTO_SETUP_IDS = Object.freeze([...FADE_1M_SETUP_IDS, TREND_EXTENSION.id]);
export const VOL_RATIO_MIN = 1.2;   // strictly greater, as backtested
// The Strong band, named so consumers that display the gates (the forex
// shadow page) read the rule's own numbers instead of copying literals
// into JSX, where they'd drift the day anyone retunes anything.
export const STRONG_RSI_CALL = 25;  // RSI at or below: CALL
export const STRONG_RSI_PUT = 75;   // RSI at or above: PUT
export const MAX_PER_WINDOW = 2;

// The 5-minute fade this replaces (PR #47). Its rows stay in history,
// labelled and excluded from the 1-minute live stats, so this is kept only
// to name them correctly.
export const PREVIOUS_5M = Object.freeze({
  id: 'rsi-fade-expanding-vol', name: 'Fade extremes (previous 5-minute)',
  calibratedProbability: 0.59,
});
// Back-compat name for anything still importing the old export.
export const FADE_EXTREMES = PREVIOUS_5M;

// The strategies the backtest rejected, kept in code so the page shows the
// exact measured numbers rather than a paraphrase that can drift.
export const REGIME_EVIDENCE = Object.freeze({
  trendPullback: 'The best trend-pullback variant (enter into a counter-move of at least 1 ATR) won 50.3% in train and 49.9% in holdout. Confirming candles made it worse, because the bounce had already happened.',
  rangeSwing: 'Fading RSI extremes inside a classified range went 49.7% in train and 54.1% in holdout — a swing that large is the signature of noise, and even the good period is below break-even. Fading the range edge itself won 50.3% / 51.8% on over 230 signals a day.',
  combined: 'The full regime-switching system — pullbacks in trend, swings in range — won 50.0% / 52.1% at about 93 signals a day, and a loose version produced 592 signals a day at about 51%. Frequency was never the problem; every classifier\'s "trend" simply reverts over the next minute.',
  boundary: 'Timing matters more than any indicator tested. This rule won 57.8% / 57.5% at 5-minute boundaries, but the identical rule evaluated every minute dilutes to 53.3% / 55.2%, below break-even. That\'s why signals only fire at boundaries even though the cycle now runs every minute.',
  trendExtension: 'About 74% of the fade rule\'s signals fire while the market classifies as trending, and the trade goes against that trend. In plain terms, most signals fade a trend that has pushed too far at the candle close — the snapback is the edge, not the trend and not the quiet range.',
  otc: 'A 1-minute trade is more exposed to OTC quote differences than a 5-minute one, because the moves are smaller: a 0.1 ATR haircut takes Tier 1 from 57.6% to 54.8%, and 0.2 ATR takes it to 50.8%. A generated OTC quote also may not have the 5-minute-boundary snapback at all, since its price isn\'t traded flow. Nobody should stake real money on these numbers until the shadow log has been compared with the platform\'s own quotes for a few hundred trades.',
  twoMinute: 'A 2-minute expiry beat 1 minute for every tier (Tier 1 58.5% vs 57.6%, Tier 2 57.9% vs 54.8%, Tier 3 55.2% vs 54.4%). If the platform offers 2 minutes at a similar payout, that\'s the better trade, and it makes the frequent tiers viable instead of marginal.',
  oldEngine: 'The original confluence engine won 46.1% over 8,464 backtested signals, and its 85–90% "confidence" band won 47.7%. Its history is kept in the database but excluded from every number on this page.',
});

export const ASSUMED_PAYOUT = 0.8;
export const BREAK_EVEN = 1 / (1 + ASSUMED_PAYOUT); // 0.5556
export const expectancyPerUnit = (p = FADE_1M_TIERS[0].calibratedProbability) =>
  Number((p * ASSUMED_PAYOUT - (1 - p)).toFixed(3));
export const tierView = t => ({ ...t,
  confidencePercent: t.measured.winRate,
  breakEven: Number((BREAK_EVEN * 100).toFixed(1)),
  belowBreakEven: t.measured.winRate < BREAK_EVEN * 100,
  expectancyPerUnit: expectancyPerUnit(t.calibratedProbability) });

// Which tier a rounded RSI belongs to, and in which direction. Nothing
// beyond 35/65 ever signals: the RSI 36–40 band measured 52.6%, and a
// tier that bad isn't a frequency option, it's a donation.
export function tierForRsi(strength) {
  if (!Number.isFinite(strength)) return null;
  const pick = (tier, direction) => ({ ...FADE_1M_TIERS[tier - 1], direction });
  if (strength <= STRONG_RSI_CALL) return pick(1, 'CALL');
  if (strength <= 30) return pick(2, 'CALL');
  if (strength <= 35) return pick(3, 'CALL');
  if (strength >= STRONG_RSI_PUT) return pick(1, 'PUT');
  if (strength >= 70) return pick(2, 'PUT');
  if (strength >= 65) return pick(3, 'PUT');
  return null;
}

// --- Indicators, byte-for-byte the definitions the backtest used ---------
// RSI: Wilder smoothing seeded on the first 14 closes, then Math.round —
// the thresholds apply to the rounded number. ATR: simple mean of the
// last `period` true ranges. volRatio rounded to 3 decimals before
// comparing with 1.2. EMA: pandas ewm(span, adjust=False), seeded on the
// first close.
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
export function ema(closes, span) {
  const alpha = 2 / (span + 1);
  let value = closes[0];
  for (const close of closes.slice(1)) value += alpha * (close - value);
  return value;
}

// The combined ER+EMA classifier from the backtest, exactly as frozen
// there. Efficiency ratio over 60 minutes is |net move| ÷ total path, so
// it asks how much of the hour's travel actually went anywhere. Trend
// needs ER ≥ 0.25 with EMA21 separated from EMA50 by at least 0.3·ATR60
// in the same direction (only about 10% of minutes qualify, which is what
// a real trend filter should do); range needs ER ≤ 0.15 with the EMAs
// within 0.5·ATR60; everything else is transitional, with the 60-minute
// lean shown so the label never pretends to have no direction at all.
export function classifyRegime(trailing) {
  const closes = trailing.map(c => c.close);
  const last = closes.at(-1);
  const move60 = last - closes.at(-61);
  let path = 0;
  for (let i = closes.length - 60; i < closes.length; i++)
    path += Math.abs(closes[i] - closes[i - 1]);
  const er60 = path ? Math.abs(move60) / path : 0;
  const atr60 = atr(trailing, 60);
  const separation = atr60 ? (ema(closes, 21) - ema(closes, 50)) / atr60 : 0;
  const lean = move60 > 0 ? 'up' : move60 < 0 ? 'down' : 'sideways';
  const base = { er60: Number(er60.toFixed(3)),
    emaSeparation: Number(separation.toFixed(3)), lean };
  if (er60 >= 0.25 && Math.sign(separation) === Math.sign(move60)
      && Math.abs(separation) >= 0.3 && move60 !== 0)
    return { ...base, id: `trend-${lean}`, kind: 'trend', direction: lean,
      label: `Trend ${lean}` };
  if (er60 <= 0.15 && Math.abs(separation) < 0.5)
    return { ...base, id: 'range', kind: 'range', direction: 'sideways',
      label: 'Swing / range' };
  return { ...base, id: 'transitional', kind: 'transitional',
    direction: lean, label: lean === 'sideways' ? 'Transitional' : `Transitional · leaning ${lean}` };
}

export const WINDOW_CANDLES = 180; // trailing candles the backtest evaluated

// Shared candle hygiene: the exact candle that closes at `closeSec`, the
// 180 trailing closed candles ending there, no gaps stretching the
// window, no degenerate feed. A series that fails any of this explains
// itself; it never produces a regime label or a signal built on a
// neighbour candle.
function prepare(candles, closeSec) {
  const byTime = new Map((candles || [])
    .filter(c => [c.open, c.high, c.low, c.close].every(Number.isFinite))
    .map(c => [c.time, c]));
  const signalCandle = byTime.get(closeSec - 60);
  if (!signalCandle) {
    const latest = byTime.size ? Math.max(...byTime.keys()) : 0;
    return { error: latest
      ? `NO TRADE — the candle closing at this boundary hasn't been published (latest close ${Math.round((closeSec - (latest + 60)) / 60)} min before it). Stale data never signals.`
      : 'NO TRADE — no candles from the feed. Waiting.' };
  }
  const trailing = [...byTime.values()]
    .filter(c => c.time <= closeSec - 60)
    .sort((a, b) => a.time - b.time)
    .slice(-WINDOW_CANDLES);
  if (trailing.length < WINDOW_CANDLES)
    return { error: `NO TRADE — only ${trailing.length} closed candles available, the backtested rule needs ${WINDOW_CANDLES}. Waiting.` };
  if (trailing.at(-1).time - trailing[0].time > 190 * 60)
    return { error: 'NO TRADE — gaps in the candle history stretch the 180-candle window. Waiting for a clean series.' };
  // Yahoo's EUR/GBP/AUD series were degenerate (open=high=low=close on
  // every candle). Those assets are dropped, and this guard keeps any
  // future feed honest too.
  const degenerate = trailing.filter(c => c.open === c.high && c.high === c.low && c.low === c.close).length;
  if (degenerate > trailing.length / 2)
    return { error: 'NO TRADE — this feed returns degenerate candles (open = high = low = close), so there is no real price action to measure.' };
  const closes = trailing.map(c => c.close);
  const atr14 = atr(trailing, 14), atr60 = atr(trailing, 60);
  const last20 = closes.slice(-20);
  const mean20 = sma(last20);
  const sd20 = Math.sqrt(sma(last20.map(c => (c - mean20) ** 2)));
  return { trailing, base: {
    price: signalCandle.close,
    rsi: Math.round(rsi(closes)),
    volRatio: atr60 ? Number((atr14 / atr60).toFixed(3)) : null,
    atr: atr14,
    bollingerZ: sd20 ? Number(((signalCandle.close - mean20) / sd20).toFixed(3)) : null,
    regime: classifyRegime(trailing),
    candleCloseAt: new Date(closeSec * 1000).toISOString(),
  } };
}

const empty = reason => ({ signal: null, reason, price: null, rsi: null,
  volRatio: null, regime: null });

// A regime snapshot for the page, taken on the latest closed candle the
// feed has actually published. Mid-minute cycles use this: the regime can
// be a minute behind the clock without harming anyone, while a signal
// can't, which is why only the snapshot is allowed this slack. Anything
// older than five minutes is stale and shows no label at all.
export function snapshotAsset(candles, nowSec) {
  const closed = (candles || []).filter(c => c.time + 60 <= nowSec)
    .sort((a, b) => a.time - b.time);
  if (!closed.length) return empty('NO TRADE — no closed candles from the feed. Waiting.');
  const closeSec = closed.at(-1).time + 60;
  if (nowSec - closeSec > 300)
    return empty(`NO TRADE — the feed's latest closed candle is ${Math.round((nowSec - closeSec) / 60)} minutes old. Stale data doesn't get a regime label.`);
  const { error, base } = prepare(candles, closeSec);
  return error ? empty(error) : { ...base, signal: null, reason: null };
}

// Evaluate one asset for one exact boundary. `boundarySec` is the entry
// time in epoch seconds and must sit on a 5-minute boundary; the signal
// candle is the one that CLOSES there (starts boundary-60), and expiry is
// 60 seconds later. The regime rides along on every result, signal or
// not, purely as context.
export function analyzeFade(candles, boundarySec) {
  if (boundarySec % 300 !== 0) return empty('NO TRADE — not a 5-minute boundary. Waiting.');
  const { error, base } = prepare(candles, boundarySec);
  if (error) return empty(error);
  const { rsi: strength, volRatio, regime, bollingerZ } = base;
  const found = tierForRsi(strength);
  const fadeFires = found && volRatio > VOL_RATIO_MIN;
  if (!fadeFires) {
    // Second technique: Bollinger trend-extension snapback. Location,
    // not RSI — a confirmed trend stretched 2σ from its 20-minute mean
    // at the boundary close, faded for the expiry minute.
    const trendDir = regime.kind === 'trend' ? (regime.direction === 'up' ? 1 : -1) : 0;
    if (trendDir && bollingerZ != null && trendDir * bollingerZ >= 2) {
      const direction = trendDir > 0 ? 'PUT' : 'CALL';
      return { ...base, signal: {
        direction,
        setup: TREND_EXTENSION.id,
        setupName: 'Trend-extension snapback · Bollinger 2σ',
        tier: TREND_EXTENSION.tier,
        tierName: TREND_EXTENSION.tierName,
        indicator: TREND_EXTENSION.indicator,
        confidencePercent: TREND_EXTENSION.measured.winRate,
        regime: regime.id, regimeLabel: regime.label, regimeDirection: regime.direction,
        probability: TREND_EXTENSION.calibratedProbability,
        confidence: Math.round(TREND_EXTENSION.calibratedProbability * 100),
        measured: TREND_EXTENSION.measured,
        belowBreakEven: false,
        extremity: 20 + Math.abs(bollingerZ) * 5,
        reasons: [
          `Trend-extension snapback: confirmed ${regime.label.toLowerCase()} stretched to ${bollingerZ}σ from the 20-minute mean at the 5-minute close, so the expiry minute is faded ${direction} — location, not RSI (RSI ${strength} reaches no fade tier)`,
          `Regime: ${regime.label} (efficiency ratio ${regime.er60}, EMA21−EMA50 ${regime.emaSeparation}·ATR60). Trend continuation at these boundaries measured 31–53% and was rejected; the snapback is the technique this market pays for`,
          `Measured rate when no RSI tier fires: ${TREND_EXTENSION.measured.winRate}% over ${TREND_EXTENSION.measured.n.toLocaleString('en-US')} backtested trades (train ${TREND_EXTENSION.measured.train}%, holdout ${TREND_EXTENSION.measured.holdout}%). Break-even at an 80% payout is 55.6%`,
        ],
      }, reason: null };
    }
    if (!found)
      return { ...base, signal: null,
        reason: `NO TRADE — RSI ${strength} isn't stretched enough for any tier (the widest needs ≤35 for a CALL or ≥65 for a PUT), and no trend-extension snapback either (Bollinger ${bollingerZ ?? '—'}σ, needs a confirmed trend stretched ≥2σ). Regime: ${regime.label}. Waiting.` };
    return { ...base, signal: null,
      reason: `NO TRADE — RSI ${strength} reaches Tier ${found.tier} (${found.name}), but volatility isn't expanding (ATR14/ATR60 = ${volRatio ?? '—'}, needs > ${VOL_RATIO_MIN}). The backtest only earned its rates with that condition. Waiting.` };
  }

  const { direction, ...tier } = found;
  const against = regime.kind === 'trend'
    && ((regime.direction === 'up') === (direction === 'PUT'));
  // Regime-conditioned calibration (2026-12-22): counter-trend fades in a
  // confirmed trend are the best cell in every tier; the same tier
  // outside a trend is weaker. The label follows the cell the signal
  // actually sits in, not the blended tier rate.
  const cell = against ? tier.regimeCells.trendExtension : tier.regimeCells.other;
  const view = { belowBreakEven: cell.winRate < BREAK_EVEN * 100 };
  return { ...base, signal: {
    direction,
    setup: tier.id,
    setupName: `Fade 1-minute · Tier ${tier.tier} ${tier.name}`,
    tier: tier.tier,
    tierName: tier.name,
    indicator: tier.indicator,
    confidencePercent: cell.winRate,
    regime: regime.id,
    regimeLabel: regime.label,
    regimeDirection: regime.direction,
    probability: Math.floor(cell.winRate) / 100,
    confidence: Math.floor(cell.winRate), // legacy column, calibrated value
    measured: cell,
    belowBreakEven: view.belowBreakEven,
    extremity: Math.abs(strength - 50),
    reasons: [
      `Tier ${tier.tier} ${tier.name} (${tier.rsiLabel}): RSI(14) ${strength}, so price has ${direction === 'CALL' ? 'fallen' : 'run'} too far too fast into the 5-minute close`,
      `Regime: ${regime.label} (efficiency ratio ${regime.er60}, EMA21−EMA50 ${regime.emaSeparation}·ATR60)${against ? ' — this fades the trend extension, the best-measured cell in this tier' : ' — outside a confirmed trend, where this tier measured weaker'}`,
      `Volatility expanding: ATR(14)/ATR(60) = ${volRatio} (> 1.2), the condition the backtest required`,
      `Measured rate for this tier ${against ? 'fading a confirmed trend extension' : 'outside a confirmed trend'}: ${cell.winRate}% over ${cell.n.toLocaleString('en-US')} backtested trades on Coinbase spot (train ${cell.train}%, holdout ${cell.holdout}%). Break-even at an 80% payout is 55.6%${view.belowBreakEven ? ', so this cell is BELOW break-even at that payout — it needs roughly 85%+ payout, or the 2-minute expiry, to be worth taking' : ''}`,
    ],
  }, reason: null };
}

// Correlation limit: four crypto assets often stretch in the same move,
// and taking all of them is one trade taken four times. Keep at most two,
// best tier first and then by |RSI−50| — a Strong signal never loses its
// slot to a Frequent one. The rest are labelled, not silently dropped.
export function limitPerWindow(evaluated) {
  const firing = evaluated.filter(a => a.signal)
    .sort((a, b) => a.signal.tier - b.signal.tier
      || b.signal.extremity - a.signal.extremity);
  for (const asset of firing.slice(MAX_PER_WINDOW)) {
    asset.reason = `NO TRADE — Tier ${asset.signal.tier} ${asset.signal.direction} qualified (RSI ${asset.rsi}), but ${firing.length} correlated assets stretched in the same window and only ${MAX_PER_WINDOW} are taken, best tier first. Taking every clustered signal is how the backtest lost 16 in a row.`;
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
