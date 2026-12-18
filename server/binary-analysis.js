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
// an uptrend. A signal needs a clear net score and enough volatility for a
// 5-minute expiry to be meaningful; otherwise the answer is no signal.
// Frankin's floor (2026-12-18): never emit a signal below 75% confidence —
// weaker setups are NO TRADE / waiting, on the page and in Telegram alike.
export const MIN_SIGNAL_CONFIDENCE = 75;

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
  const resistances = cluster(highs).filter(l => l.price > price).sort((a, b) => a.price - b.price);
  const supports = cluster(lows).filter(l => l.price < price).sort((a, b) => b.price - a.price);
  return { resistance: resistances[0] || null, support: supports[0] || null,
           swingHighs: highs, swingLows: lows };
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
  if (swingHighs.length >= 2 && swingLows.length >= 2) {
    const hh = swingHighs.at(-1).price > swingHighs.at(-2).price;
    const hl = swingLows.at(-1).price > swingLows.at(-2).price;
    const lh = swingHighs.at(-1).price < swingHighs.at(-2).price;
    const ll = swingLows.at(-1).price < swingLows.at(-2).price;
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

  // Candlesticks + body strength.
  const pattern = candlestickPattern(usable);
  if (pattern?.score) vote(pattern.score, `Candlestick: ${pattern.name}`);
  const bodies = usable.slice(-3).map(c => c.close - c.open);
  if (bodies.every(b => b > 0)) vote(0.5, 'Three bullish closes in a row');
  if (bodies.every(b => b < 0)) vote(-0.5, 'Three bearish closes in a row');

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
  const direction = net > 0 ? 'CALL' : 'PUT';
  // No CALL straight into strong resistance with no room, and vice versa.
  const blocked = direction === 'CALL'
    ? near(levels.resistance) && levels.resistance.touches >= 2 && net < 6
    : near(levels.support) && levels.support.touches >= 2 && -net < 6;
  const confidence = Math.min(90, Math.round(55 + Math.abs(net) * 3.5));
  const signal = volatileEnough && !blocked && Math.abs(net) >= 4
    && confidence >= MIN_SIGNAL_CONFIDENCE ? {
    direction,
    confidence,
    reasons: votes.filter(v => direction === 'CALL' ? v.score > 0 : v.score < 0)
      .sort((a, b) => Math.abs(b.score) - Math.abs(a.score)).map(v => v.reason),
    against: votes.filter(v => direction === 'CALL' ? v.score < 0 : v.score > 0).map(v => v.reason),
  } : null;

  return {
    price, trend, rsi: Math.round(strength), stochastic: Math.round(stochastic),
    momentum: Number(momentum.toFixed(3)), atr: volatility,
    pattern: pattern?.name || null,
    support: levels.support?.price ?? null, resistance: levels.resistance?.price ?? null,
    score: { bullish: Number(bullish.toFixed(1)), bearish: Number(bearish.toFixed(1)), net: Number(net.toFixed(1)) },
    signal,
    reason: signal ? null : !volatileEnough ? 'NO TRADE — market too quiet for a 5-minute expiry (low ATR). Waiting.'
      : blocked ? `NO TRADE — price is at ${direction === 'CALL' ? 'resistance' : 'support'} with no room to move. Waiting.`
      : Math.abs(net) >= 4
        ? `NO TRADE — setup confidence ${confidence}% is below the ${MIN_SIGNAL_CONFIDENCE}% minimum. Waiting for a stronger setup.`
        : `NO TRADE — evidence is split (bullish ${bullish.toFixed(1)} vs bearish ${bearish.toFixed(1)}), below the ${MIN_SIGNAL_CONFIDENCE}% minimum. Waiting.`,
  };
}
