// Technical analysis for the Binary Expert Trader, on real 1-minute OHLCV
// candles. The old engine only followed trend, so an up hour produced only
// CALLs. This one scores bullish and bearish evidence independently:
//
//   trend (EMA 9/21/50) · market structure (higher highs / lower lows,
//   break of structure) · support & resistance (swing pivots, bounces,
//   breakouts, room to move) · candlestick patterns (engulfing, pin bars,
//   morning/evening star, doji, marubozu, inside bar) · price action
//   (rejection wicks, body strength) · MACD · RSI with overbought/oversold
//   reversal weight · stochastic · Bollinger position · VWAP · ATR
//   volatility filter.
//
// Overbought price pressing into resistance therefore scores PUT even inside
// an uptrend. Since 2026-12-18 a high score alone cannot emit anything: the
// setup must also pass three explicit gates — validated market levels with
// room to move, confirmed direction (never anticipation), and a candlestick
// pattern paired with a named strategy in the right location. A signal also
// needs enough volatility for a 5-minute expiry to be meaningful.
// Frankin's floor (2026-12-18): never emit a signal below 70% confidence —
// weaker setups are NO TRADE / waiting, on the page and in Telegram alike.
export const MIN_SIGNAL_CONFIDENCE = 70;

const emaSeries = (values, period) => {
  const k = 2 / (period + 1); const out = [];
  values.forEach((v, i) => out.push(i === 0 ? v : v * k + out[i - 1] * (1 - k)));
  return out;
};
const sma = values => values.reduce((a, b) => a + b, 0) / values.length;
const fmt = n => Number(n).toLocaleString('en-US', { maximumFractionDigits: 6 });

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

export function atr(candles, period = 14) {
  const ranges = candles.slice(1).map((c, i) => Math.max(
    c.high - c.low, Math.abs(c.high - candles[i].close), Math.abs(c.low - candles[i].close)));
  return ranges.length ? sma(ranges.slice(-period)) : 0;
}

// Swing pivots: a high higher than its neighbours on both sides.
export function swingLevels(candles, span = 3) {
  const highs = [], lows = [];
  for (let i = span; i < candles.length - span; i++) {
    const window = candles.slice(i - span, i + span + 1);
    if (candles[i].high === Math.max(...window.map(c => c.high))) highs.push({ i, price: candles[i].high });
    if (candles[i].low === Math.min(...window.map(c => c.low))) lows.push({ i, price: candles[i].low });
  }
  return { highs, lows };
}

export function supportResistance(candles, price) {
  const { highs, lows } = swingLevels(candles.slice(-120));
  const cluster = levels => {
    const out = [];
    for (const level of levels) {
      const near = out.find(o => Math.abs(o.price - level.price) / price < 0.0008);
      if (near) { near.touches++; near.price = (near.price + level.price) / 2; }
      else out.push({ price: level.price, touches: 1 });
    }
    return out;
  };
  const resistanceLevels = cluster(highs), supportLevels = cluster(lows);
  const resistances = resistanceLevels.filter(l => l.price > price).sort((a, b) => a.price - b.price);
  const supports = supportLevels.filter(l => l.price < price).sort((a, b) => b.price - a.price);
  // All clusters too: resistance price has closed above is a broken/flipped
  // level, and support price has closed below is the mirror image.
  return { resistance: resistances[0] || null, support: supports[0] || null,
           resistanceLevels, supportLevels, swingHighs: highs, swingLows: lows };
}

export function candlestickPattern(candles) {
  const [a, b, c] = candles.slice(-3);
  if (!c) return null;
  const body = x => Math.abs(x.close - x.open);
  const range = x => Math.max(x.high - x.low, 1e-12);
  const upper = x => x.high - Math.max(x.open, x.close);
  const lower = x => Math.min(x.open, x.close) - x.low;
  const bull = x => x.close > x.open, bear = x => x.close < x.open;

  if (bear(b) && bull(c) && c.close >= b.open && c.open <= b.close && body(c) > body(b))
    return { name: 'bullish engulfing', score: 2 };
  if (bull(b) && bear(c) && c.close <= b.open && c.open >= b.close && body(c) > body(b))
    return { name: 'bearish engulfing', score: -2 };
  if (a && bear(a) && body(b) < range(b) * 0.3 && bull(c) && c.close > (a.open + a.close) / 2)
    return { name: 'morning star', score: 2 };
  if (a && bull(a) && body(b) < range(b) * 0.3 && bear(c) && c.close < (a.open + a.close) / 2)
    return { name: 'evening star', score: -2 };
  if (lower(c) > body(c) * 2 && upper(c) < body(c)) return { name: 'hammer / bullish pin bar', score: 1.5 };
  if (upper(c) > body(c) * 2 && lower(c) < body(c)) return { name: 'shooting star / bearish pin bar', score: -1.5 };
  if (body(c) > range(c) * 0.85) return bull(c)
    ? { name: 'bullish marubozu (full-body close)', score: 1.5 }
    : { name: 'bearish marubozu (full-body close)', score: -1.5 };
  if (body(c) < range(c) * 0.1) return { name: 'doji (indecision)', score: 0 };
  if (c.high < b.high && c.low > b.low) return { name: 'inside bar (compression)', score: 0 };
  return null;
}

const REVERSAL_PATTERNS = /engulfing|star|pin bar|hammer/;

// The directional candle evidence, classified so it can be paired with a
// strategy. Doji and an unbroken inside bar are indecision/compression and
// never count; an inside bar only counts once price closes out of it.
export function directionalPattern(candles) {
  const pattern = candlestickPattern(candles);
  if (pattern?.score) return { name: pattern.name,
    direction: pattern.score > 0 ? 'CALL' : 'PUT', score: Math.abs(pattern.score),
    kind: REVERSAL_PATTERNS.test(pattern.name) ? 'reversal' : 'continuation' };
  const [a, b, c] = candles.slice(-3);
  if (a && b.high < a.high && b.low > a.low) {
    if (c.close > b.high) return { name: 'inside-bar break up', direction: 'CALL', score: 1.5, kind: 'continuation' };
    if (c.close < b.low) return { name: 'inside-bar break down', direction: 'PUT', score: 1.5, kind: 'continuation' };
  }
  const bodies = candles.slice(-3).map(x => x.close - x.open);
  if (bodies.length === 3 && bodies.every(x => x > 0))
    return { name: 'three bullish closes', direction: 'CALL', score: 1.5, kind: 'continuation' };
  if (bodies.length === 3 && bodies.every(x => x < 0))
    return { name: 'three bearish closes', direction: 'PUT', score: 1.5, kind: 'continuation' };
  return null;
}

// Three explicit gates (Frankin, 2026-12-18). Weighted evidence decides
// confidence, but only a setup that clears every gate may become a signal:
//   1. Levels: a validated level (2+ touches) behind price, at least
//      1.5 ATR of room to a strong opposing level (1 ATR to a weak one),
//      no chop in the middle of a tight range, and a breakout must be a
//      close beyond the level held by a retest or a second close — a wick
//      through it is not a breakout.
//   2. Confirmation: trend/breakout setups need EMA alignment, agreeing
//      market structure or a break of structure, a confirming close, and
//      MACD/momentum not actively opposing. Reversals instead need a
//      confirming close away from the level plus a micro structure break
//      or turning momentum, since the EMA stack legitimately lags a turn.
//   3. Strategy: the candle pattern must fit a named strategy in the right
//      location. Reversals count only at validated support/resistance,
//      continuation only with the trend, breakout patterns only on a
//      confirmed break. Anything else adds no score at all.
export function assessTradeGates(ctx) {
  const { direction, atr: volatility, pattern } = ctx;
  const call = direction === 'CALL';
  const opposingName = call ? 'resistance' : 'support';
  const behindName = call ? 'support' : 'resistance';
  const roomNeeded = ctx.opposing?.touches >= 2 ? 1.5 : 1;
  const levelProblems = [];
  if (ctx.wickThrough) levelProblems.push(
    `a wick through ${opposingName} ${fmt(ctx.opposing.price)} is not a breakout — waiting for a close beyond it`);
  if (ctx.tightRange) levelProblems.push(
    'price is chopping in the middle of a tight range, with levels too close on both sides');
  if (!ctx.behind) levelProblems.push(
    `no validated ${behindName} (2+ touches) behind price, so the level context is unclear`);
  if (ctx.opposing && ctx.roomATR < roomNeeded) levelProblems.push(
    `only ${ctx.roomATR.toFixed(1)}× ATR of room to ${opposingName} ${fmt(ctx.opposing.price)} (${ctx.opposing.touches} touches), not enough for a 5-minute expiry`);

  // Which strategy could this pattern belong to, given where price is?
  let strategy = null, strategyKind = null, strategyProblem = null;
  if (!pattern) strategyProblem = 'no directional candlestick pattern to pair with a strategy yet';
  else if (pattern.direction !== direction)
    strategyProblem = `the ${pattern.name} points the other way`;
  else if (ctx.confirmedBreak) {
    strategyKind = 'breakout';
    strategy = `confirmed breakout (${call ? 'above' : 'below'} ${fmt(ctx.brokenLevel.price)}, ${ctx.brokenLevel.touches} touches${ctx.retestHeld ? ', retest held' : ', second close beyond'}) + ${pattern.name}`;
  } else if (pattern.kind === 'reversal') {
    if (ctx.atValidatedLevel) {
      strategyKind = 'reversal';
      strategy = `${behindName} rejection at ${fmt(ctx.behind.price)} (${ctx.behind.touches} touches) + ${pattern.name}`;
    } else strategyProblem =
      `a ${pattern.name} away from validated ${behindName} doesn't count — reversal patterns only count at a level`;
  } else {
    strategyKind = 'continuation';
    strategy = `trend continuation + ${pattern.name}`;
  }

  const missing = [];
  if (strategyKind === 'reversal') {
    if (!ctx.confirmingClose) missing.push('a confirming close away from the level');
    if (!ctx.microBreak && !ctx.momentumTurning)
      missing.push('a micro structure break or turning momentum');
  } else if (strategyKind) {
    if (!ctx.emaAligned) missing.push('EMA alignment with the direction');
    if (!ctx.structureAligned) missing.push('agreeing market structure or a break of structure');
    if (!ctx.confirmingClose) missing.push('a confirming close in the signal direction');
    if (ctx.macdOpposing) missing.push('MACD to stop opposing the direction');
    if (ctx.momentumOpposing) missing.push('5-minute momentum to stop opposing the direction');
  }

  const waitingFor = [
    ...levelProblems,
    ...(strategyProblem ? [strategyProblem] : []),
    ...(missing.length ? [`direction confirmation: ${missing.join(', ')}`] : []),
  ];
  return {
    direction, passed: waitingFor.length === 0,
    levels: { validated: Boolean(ctx.behind) && !levelProblems.length,
      behind: ctx.behind, opposing: ctx.opposing,
      roomATR: ctx.opposing ? Number(ctx.roomATR.toFixed(2)) : null,
      tightRange: Boolean(ctx.tightRange), wickThrough: Boolean(ctx.wickThrough),
      confirmedBreak: Boolean(ctx.confirmedBreak), retestHeld: Boolean(ctx.retestHeld),
      problems: levelProblems },
    confirmation: { confirmed: Boolean(strategyKind) && missing.length === 0, missing },
    strategy: waitingFor.length === 0 ? strategy : null,
    candidateStrategy: strategy, strategyKind,
    pattern: pattern?.direction === direction ? pattern : null,
    waitingFor,
    reason: waitingFor.length ? waitingFor.join('; ') : null,
  };
}


export function analyze(candles, kind = 'crypto') {
  const usable = candles.filter(c => [c.open, c.high, c.low, c.close].every(Number.isFinite));
  if (usable.length < 60) return null;
  const closes = usable.map(c => c.close);
  const price = closes.at(-1);
  const last = usable.at(-1);
  const volatility = atr(usable);
  const votes = [];
  const vote = (score, reason) => { if (score) votes.push({ score, reason }); };

  // Trend: EMA stack.
  const [e9, e21, e50] = [9, 21, 50].map(p => emaSeries(closes, p).at(-1));
  const trend = e9 > e21 && e21 > e50 ? 'up' : e9 < e21 && e21 < e50 ? 'down' : 'sideways';
  if (trend === 'up') vote(2, 'EMA 9 > 21 > 50 uptrend stack');
  else if (trend === 'down') vote(-2, 'EMA 9 < 21 < 50 downtrend stack');
  else vote(price > e21 ? 0.5 : -0.5, `Price ${price > e21 ? 'above' : 'below'} EMA 21 in a sideways market`);

  // Market structure + break of structure.
  const levels = supportResistance(usable, price);
  const { swingHighs, swingLows } = levels;
  let bullishStructure = false, bearishStructure = false;
  if (swingHighs.length >= 2 && swingLows.length >= 2) {
    const hh = swingHighs.at(-1).price > swingHighs.at(-2).price;
    const hl = swingLows.at(-1).price > swingLows.at(-2).price;
    const lh = swingHighs.at(-1).price < swingHighs.at(-2).price;
    const ll = swingLows.at(-1).price < swingLows.at(-2).price;
    bullishStructure = (hh && hl) || price > swingHighs.at(-1).price;
    bearishStructure = (lh && ll) || price < swingLows.at(-1).price;
    if (hh && hl) vote(1.5, 'Higher highs and higher lows (bullish structure)');
    else if (lh && ll) vote(-1.5, 'Lower highs and lower lows (bearish structure)');
    if (price > swingHighs.at(-1).price) vote(1.5, `Break of structure above ${fmt(swingHighs.at(-1).price)}`);
    if (price < swingLows.at(-1).price) vote(-1.5, `Break of structure below ${fmt(swingLows.at(-1).price)}`);
  }

  // Support & resistance: proximity in ATR units, touches = strength.
  const near = level => level && volatility && Math.abs(level.price - price) <= volatility * 1.2;
  if (near(levels.support)) {
    const bouncing = last.close > last.open && (Math.min(last.open, last.close) - last.low) > Math.abs(last.close - last.open);
    vote(bouncing ? 2 : 1, `${bouncing ? 'Bounce with rejection wick at' : 'Holding'} support ${fmt(levels.support.price)} (${levels.support.touches} touches)`);
  }
  if (near(levels.resistance)) {
    const rejected = last.close < last.open && (last.high - Math.max(last.open, last.close)) > Math.abs(last.close - last.open);
    vote(rejected ? -2 : -1, `${rejected ? 'Rejection wick at' : 'Pressing into'} resistance ${fmt(levels.resistance.price)} (${levels.resistance.touches} touches)`);
  }

  // Candlesticks earn no score here. A pattern only counts once the gates
  // below pair it with a named strategy in the right location.
  const pattern = candlestickPattern(usable);
  const tradePattern = directionalPattern(usable);

  // MACD histogram direction and expansion.
  const fast = emaSeries(closes, 12), slow = emaSeries(closes, 26);
  const macdLine = closes.map((_, i) => fast[i] - slow[i]);
  const signalLine = emaSeries(macdLine, 9);
  const hist = macdLine.map((v, i) => v - signalLine[i]);
  if (hist.at(-1) > 0) vote(hist.at(-1) > hist.at(-2) ? 1.5 : 0.5,
    `MACD histogram positive${hist.at(-1) > hist.at(-2) ? ' and expanding' : ' but fading'}`);
  else if (hist.at(-1) < 0) vote(hist.at(-1) < hist.at(-2) ? -1.5 : -0.5,
    `MACD histogram negative${hist.at(-1) < hist.at(-2) ? ' and expanding' : ' but fading'}`);

  // RSI: control in the middle, reversal weight at the extremes.
  const strength = rsi(closes);
  if (strength >= 72) vote(-1.5, `RSI ${strength.toFixed(0)} overbought — reversal risk`);
  else if (strength <= 28) vote(1.5, `RSI ${strength.toFixed(0)} oversold — bounce risk`);
  else if (strength >= 53) vote(1, `RSI ${strength.toFixed(0)}: buyers in control`);
  else if (strength <= 47) vote(-1, `RSI ${strength.toFixed(0)}: sellers in control`);

  // Stochastic %K.
  const window14 = usable.slice(-14);
  const hi = Math.max(...window14.map(c => c.high)), lo = Math.min(...window14.map(c => c.low));
  const stochastic = hi > lo ? (price - lo) / (hi - lo) * 100 : 50;
  if (stochastic >= 85) vote(-1, `Stochastic ${stochastic.toFixed(0)} at the top of its range`);
  else if (stochastic <= 15) vote(1, `Stochastic ${stochastic.toFixed(0)} at the bottom of its range`);

  // Bollinger position (20, 2σ).
  const last20 = closes.slice(-20), mid = sma(last20);
  const sd = Math.sqrt(sma(last20.map(v => (v - mid) ** 2)));
  if (sd && price > mid + 2 * sd) vote(-1, 'Closed above the upper Bollinger band (extended)');
  else if (sd && price < mid - 2 * sd) vote(1, 'Closed below the lower Bollinger band (extended)');
  else if (sd) vote(price > mid ? 0.5 : -0.5, `Price ${price > mid ? 'above' : 'below'} the Bollinger midline`);

  // Momentum, normalised by ATR so forex and crypto compare fairly.
  const momentum = (price / closes.at(-6) - 1) * 100;
  const move = volatility ? (price - closes.at(-6)) / volatility : 0;
  if (Math.abs(move) >= 0.8) vote(Math.sign(move) * Math.min(1.5, Math.abs(move) / 2),
    `5-minute momentum ${momentum > 0 ? '+' : ''}${momentum.toFixed(3)}% (${Math.abs(move).toFixed(1)}× ATR)`);

  // VWAP when volume exists (crypto).
  const withVolume = usable.slice(-60).filter(c => c.volume > 0);
  if (withVolume.length > 20) {
    const vwap = withVolume.reduce((a, c) => a + (c.high + c.low + c.close) / 3 * c.volume, 0)
      / withVolume.reduce((a, c) => a + c.volume, 0);
    vote(price > vwap ? 0.5 : -0.5, `Price ${price > vwap ? 'above' : 'below'} session VWAP`);
  }

  const bullish = votes.filter(v => v.score > 0).reduce((a, v) => a + v.score, 0);
  const bearish = -votes.filter(v => v.score < 0).reduce((a, v) => a + v.score, 0);
  const net = bullish - bearish;
  // A 5-minute binary needs movement: skip dead markets.
  const volatileEnough = volatility / price > (kind === 'forex' ? 0.00004 : 0.0003);

  const validated = level => level?.touches >= 2;
  const below = [...levels.supportLevels, ...levels.resistanceLevels]
    .filter(l => l.price < price && validated(l)).sort((a, b) => b.price - a.price)[0] || null;
  const above = [...levels.supportLevels, ...levels.resistanceLevels]
    .filter(l => l.price > price && validated(l)).sort((a, b) => a.price - b.price)[0] || null;
  const tightRange = Boolean(levels.support && levels.resistance && volatility
    && (levels.resistance.price - levels.support.price) / volatility < 2.5
    && Math.min(price - levels.support.price, levels.resistance.price - price) / volatility > 0.5);
  const prevClose = closes.at(-2);
  const histNow = hist.at(-1), histPrev = hist.at(-2);
  const shortMove = price - closes.at(-4);

  const gateContext = direction => {
    const call = direction === 'CALL';
    const opposing = call ? levels.resistance : levels.support;
    const behind = call ? below : above;
    // A breakout is recent closes crossing a validated level and staying
    // beyond it (retest held or a second close), never a wick through it.
    const brokenLevel = (call ? levels.resistanceLevels.filter(l => l.price < price)
      : levels.supportLevels.filter(l => l.price > price))
      .filter(validated).sort((a, b) => call ? b.price - a.price : a.price - b.price)[0] || null;
    let confirmedBreak = false, retestHeld = false;
    if (brokenLevel && volatility && Math.abs(price - brokenLevel.price) <= volatility * 4) {
      const beyond = c => call ? c.close > brokenLevel.price : c.close < brokenLevel.price;
      const recent = usable.slice(-10);
      const first = recent.findIndex(beyond);
      const crossedRecently = first > 0;
      const closesBeyond = recent.slice(first < 0 ? recent.length : first).filter(beyond).length;
      retestHeld = crossedRecently && recent.slice(first + 1).some(c => beyond(c)
        && Math.abs((call ? c.low : c.high) - brokenLevel.price) <= volatility * 0.4);
      confirmedBreak = crossedRecently && beyond(last)
        && Math.abs(price - brokenLevel.price) >= volatility * 0.2
        && (retestHeld || closesBeyond >= 2);
    }
    const levelForReversal = call ? levels.support : levels.resistance;
    return {
      direction, atr: volatility, pattern: tradePattern, opposing, behind, tightRange,
      roomATR: opposing && volatility ? Math.abs(opposing.price - price) / volatility : Infinity,
      wickThrough: Boolean(opposing && (call
        ? last.high > opposing.price && last.close <= opposing.price
        : last.low < opposing.price && last.close >= opposing.price)),
      brokenLevel, confirmedBreak, retestHeld,
      atValidatedLevel: Boolean(validated(levelForReversal) && volatility
        && (Math.abs(price - levelForReversal.price) <= volatility * 1.2
          || Math.abs((call ? last.low : last.high) - levelForReversal.price) <= volatility * 0.5)),
      emaAligned: call ? trend === 'up' : trend === 'down',
      structureAligned: call ? bullishStructure : bearishStructure,
      confirmingClose: call ? last.close > last.open && last.close > prevClose
        : last.close < last.open && last.close < prevClose,
      macdOpposing: call ? histNow < 0 && histNow < histPrev : histNow > 0 && histNow > histPrev,
      momentumOpposing: call ? move <= -0.8 : move >= 0.8,
      microBreak: call ? price > Math.max(...closes.slice(-4, -1))
        : price < Math.min(...closes.slice(-4, -1)),
      momentumTurning: call ? histNow > histPrev || shortMove > 0
        : histNow < histPrev || shortMove < 0,
    };
  };
  const candidates = ['CALL', 'PUT'].map(d => {
    const gates = assessTradeGates(gateContext(d));
    const signed = (d === 'CALL' ? net : -net) + (gates.passed ? gates.pattern.score : 0);
    return { direction: d, gates, signed };
  });
  const chosen = candidates.filter(c => c.gates.passed).sort((a, b) => b.signed - a.signed)[0]
    || candidates.find(c => c.direction === (tradePattern?.direction || (net >= 0 ? 'CALL' : 'PUT')));
  const { direction, gates } = chosen;
  // Only a pattern that cleared the gates earns its score.
  const effectiveNet = chosen.signed;
  const confidence = Math.min(90, Math.round(55 + Math.max(0, effectiveNet) * 3.5));
  const signal = volatileEnough && gates.passed && effectiveNet >= 4
    && confidence >= MIN_SIGNAL_CONFIDENCE ? {
    direction,
    confidence,
    strategy: gates.strategy,
    pattern: gates.pattern.name,
    reasons: [`Strategy: ${gates.strategy}`,
      ...votes.filter(v => direction === 'CALL' ? v.score > 0 : v.score < 0)
        .sort((a, b) => Math.abs(b.score) - Math.abs(a.score)).map(v => v.reason)],
    against: votes.filter(v => direction === 'CALL' ? v.score < 0 : v.score > 0).map(v => v.reason),
  } : null;

  return {
    price, trend, rsi: Math.round(strength), stochastic: Math.round(stochastic),
    momentum: Number(momentum.toFixed(3)), atr: volatility,
    pattern: pattern?.name || tradePattern?.name || null,
    support: levels.support?.price ?? null, resistance: levels.resistance?.price ?? null,
    score: { bullish: Number(bullish.toFixed(1)), bearish: Number(bearish.toFixed(1)), net: Number(net.toFixed(1)) },
    gates,
    signal,
    reason: signal ? null : !volatileEnough ? 'NO TRADE — market too quiet for a 5-minute expiry (low ATR). Waiting.'
      : !gates.passed ? `NO TRADE · waiting — ${gates.reason}.${confidence < MIN_SIGNAL_CONFIDENCE ? ` Setup confidence ${confidence}% is also below the ${MIN_SIGNAL_CONFIDENCE}% minimum.` : ''}`
      : `NO TRADE — ${gates.strategy} is confirmed, but setup confidence ${confidence}% is below the ${MIN_SIGNAL_CONFIDENCE}% minimum. Waiting for stronger confluence.`,
  };
}
