// Franklin confirmation points, 2026-12-31.
// Charts show dominant direction and possible reversal. A confirmation
// point is a zone, not an exact price: imperfect swings, wicks through
// the zone, uneven tops and noisy pullbacks score by similarity.
// RSI is not read here. This module is shadow evidence logic until
// forward results and Franklin promote it; it never sends Telegram.
import { swingPoints } from './binary-chart.js';

const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

export function confirmationReading(candles, atr14) {
  const clean = (candles || []).filter(c =>
    [c.open, c.high, c.low, c.close].every(Number.isFinite));
  if (clean.length < 60 || !atr14)
    return { dominant: 'mixed', score: 0, kind: 'none', direction: null,
      supportZone: null, resistanceZone: null, invalidation: null,
      reasons: ['Not enough clean candles for confirmation structure.'] };
  const last = clean.at(-1);
  const swings = swingPoints(clean.slice(-240));
  const highs = swings.highs.slice(-2);
  const lows = swings.lows.slice(-2);
  const tolerance = 0.25 * atr14;
  const upLegs = (highs.length === 2 && highs[1].price > highs[0].price - tolerance ? 1 : 0)
    + (lows.length === 2 && lows[1].price > lows[0].price - tolerance ? 1 : 0);
  const downLegs = (highs.length === 2 && highs[1].price < highs[0].price + tolerance ? 1 : 0)
    + (lows.length === 2 && lows[1].price < lows[0].price + tolerance ? 1 : 0);
  const dominant = upLegs === 2 && downLegs < 2 ? 'up'
    : downLegs === 2 && upLegs < 2 ? 'down' : 'mixed';
  const support = lows.at(-1)?.price ?? Math.min(...clean.slice(-60).map(c => c.low));
  const resistance = highs.at(-1)?.price ?? Math.max(...clean.slice(-60).map(c => c.high));
  const zone = price => ({ price, low: price - tolerance, high: price + tolerance,
    toleranceAtr: 0.25 });
  const bodyRatio = (last.close - last.open) / Math.max(last.high - last.low, 1e-12);
  let kind = 'none', direction = null, score = 0;
  const reasons = [`Dominant structure ${dominant}; support zone ${support}, resistance zone ${resistance}.`];

  if (dominant === 'up') {
    const recent = clean.slice(-20);
    const peakIndex = recent.reduce((best, c, i) => c.close > recent[best].close ? i : best, 0);
    const pullback = recent.slice(peakIndex);
    const depthAtr = (recent[peakIndex].close - Math.min(...pullback.map(c => c.close))) / atr14;
    const held = Math.min(...pullback.map(c => c.low)) >= support - 0.5 * atr14;
    const resumed = last.close > Math.max(...clean.slice(-4, -1).map(c => c.high))
      && bodyRatio >= 0.25;
    if (depthAtr >= 0.4 && depthAtr <= 3.5 && held && resumed) {
      kind = 'pullback'; direction = 'CALL';
      score = 50 + (depthAtr <= 2 ? 15 : 8) + (held ? 15 : 0)
        + (bodyRatio >= 0.5 ? 15 : 8);
      reasons.push('Minor pullback held above confirmation support and resumed upward.');
    }
  } else if (dominant === 'down') {
    const recent = clean.slice(-20);
    const troughIndex = recent.reduce((best, c, i) => c.close < recent[best].close ? i : best, 0);
    const rally = recent.slice(troughIndex);
    const depthAtr = (Math.max(...rally.map(c => c.close)) - recent[troughIndex].close) / atr14;
    const held = Math.max(...rally.map(c => c.high)) <= resistance + 0.5 * atr14;
    const resumed = last.close < Math.min(...clean.slice(-4, -1).map(c => c.low))
      && bodyRatio <= -0.25;
    if (depthAtr >= 0.4 && depthAtr <= 3.5 && held && resumed) {
      kind = 'pullback'; direction = 'PUT';
      score = 50 + (depthAtr <= 2 ? 15 : 8) + (held ? 15 : 0)
        + (bodyRatio <= -0.5 ? 15 : 8);
      reasons.push('Minor rally failed below confirmation resistance and resumed downward.');
    }
  }

  // Reversal only after a zone break, retest and resumption. A stretched
  // oscillator alone can never create this reading.
  for (const [level, dir, opposite] of [[resistance, 'CALL', 'down'], [support, 'PUT', 'up']]) {
    const window = clean.slice(-15);
    const crossed = window.findIndex(c => dir === 'CALL'
      ? c.close > level + 0.1 * atr14 : c.close < level - 0.1 * atr14);
    if (crossed < 0 || crossed >= window.length - 1) continue;
    const after = window.slice(crossed + 1);
    const retestDistance = Math.min(...after.map(c =>
      Math.abs((dir === 'CALL' ? c.low : c.high) - level) / atr14));
    const held = after.every(c => dir === 'CALL'
      ? c.close >= level - tolerance : c.close <= level + tolerance);
    const resumed = dir === 'CALL'
      ? last.close > level && bodyRatio >= 0.3
      : last.close < level && bodyRatio <= -0.3;
    if (held && retestDistance <= 0.5 && resumed && dominant !== (dir === 'CALL' ? 'up' : 'down')) {
      const reversalScore = 55 + (retestDistance <= 0.2 ? 20 : 10)
        + (dominant === opposite ? 15 : 5);
      if (reversalScore > score) {
        kind = 'reversal'; direction = dir; score = reversalScore;
        reasons.push('Confirmation zone broke, retested within tolerance and resumed.');
      }
    }
  }

  const invalidation = direction === 'CALL' ? support - tolerance
    : direction === 'PUT' ? resistance + tolerance : null;
  return { dominant, score: clamp(Math.round(score), 0, 100),
    similarityBand: score >= 80 ? '80+' : score >= 65 ? '65-79'
      : score >= 50 ? '50-64' : 'below-50',
    kind, direction, supportZone: zone(support),
    resistanceZone: zone(resistance), invalidation,
    invalidationDistanceAtr: invalidation == null ? null
      : Number((Math.abs(last.close - invalidation) / atr14).toFixed(2)),
    reasons };
}
