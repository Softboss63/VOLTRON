// Chart-structure shadow layer (2026-12-25, docs/binary-chart-shadow.md).
// Franklin asked whether Voltron can analyze charts and ordered the
// shadow layer built. This reads structure from the same 1-minute
// candles the live engine already fetched — swing points, clustered
// support/resistance, HH/HL/LH/LL sequence, BOS/CHoCH flags, Bollinger
// position, VWAP deviation — at the same 5-minute boundaries, matching
// the 1-minute expiry horizon. No longer timeframe is read: late
// structure means late entry (template rule, 2026-12-22).
//
// One pre-registered hypothesis is traded in shadow only
// (~/workspace/voltron-trader-chart/PREREGISTRATION.md, written before
// evaluation): fade a tested level with RSI confluence. Mean reversion
// is the only family that has won at this horizon; continuation lost
// every time it was tested, so structure breaks are logged as readings
// and never traded. This layer never sends Telegram, never gates or
// alters a live RSI signal, and never touches Franklin's switch. It
// earns a promotion decision only at 200 settled shadow signals above
// the 55.6% break-even, and Franklin decides.
import { rsi, atr, classifyRegime, settleExact, BREAK_EVEN,
  VOL_RATIO_MIN, WINDOW_CANDLES } from './binary-analysis.js';

export const CHART_SETUP = Object.freeze({
  id: 'chart-level-fade-1m',
  name: 'Chart level fade (shadow)',
  indicator: Object.freeze({ colorName: 'violet', fill: '#5b21b6',
    text: '#ffffff', border: '#7c3aed', emoji: '🟣' }),
});
export const CHART_PROMOTION = Object.freeze({
  needed: 200,
  breakEven: Number((BREAK_EVEN * 100).toFixed(1)),
  criteria: '200 settled shadow signals above 55.6% (break-even at 80% payout) earns a promotion decision. Franklin decides; nothing switches on automatically, and the Pocket Option OTC quote question must be answered before any Telegram promotion.',
});
export const CHART_RULE = 'Fade a tested level: boundary close within 0.25×ATR(14) of a support/resistance level touched at least twice, RSI stretched the other way (≤35 at support for a CALL, ≥65 at resistance for a PUT), volatility expanding (ATR14/ATR60 > 1.2). Max 2 per boundary, nearest level first.';
export const CHART_MAX_PER_WINDOW = 2;
const LEVEL_ZONE_ATR = 0.25;
const MIN_TOUCHES = 2;

const round = (v, d = 3) => v == null || !Number.isFinite(v) ? null
  : Number(v.toFixed(d));

// Confirmed fractal swings, k=2: a swing high is strictly above the two
// highs each side. The two following candles must be closed, so the
// last two candles of the window can never be swings — the reading
// cannot repaint after the boundary.
export function swingPoints(candles) {
  const highs = [], lows = [];
  for (let i = 2; i < candles.length - 2; i++) {
    const c = candles[i];
    if (c.high > candles[i - 1].high && c.high > candles[i - 2].high
        && c.high >= candles[i + 1].high && c.high >= candles[i + 2].high)
      highs.push({ index: i, time: c.time, price: c.high });
    if (c.low < candles[i - 1].low && c.low < candles[i - 2].low
        && c.low <= candles[i + 1].low && c.low <= candles[i + 2].low)
      lows.push({ index: i, time: c.time, price: c.low });
  }
  return { highs, lows };
}

// Cluster swing prices into levels: sorted, a swing joins the current
// cluster while it sits within 0.25×ATR of the cluster mean. Strength
// is touches first, recency second — no invented score.
export function clusterLevels(swings, atr14, lastIndex) {
  if (!atr14) return [];
  const sorted = [...swings].sort((a, b) => a.price - b.price);
  const clusters = [];
  for (const swing of sorted) {
    const current = clusters.at(-1);
    const mean = current
      ? current.reduce((s, x) => s + x.price, 0) / current.length : null;
    if (current && Math.abs(swing.price - mean) <= LEVEL_ZONE_ATR * atr14)
      current.push(swing);
    else clusters.push([swing]);
  }
  return clusters.map(cluster => ({
    price: cluster.reduce((s, x) => s + x.price, 0) / cluster.length,
    touches: cluster.length,
    minutesAgo: lastIndex - Math.max(...cluster.map(x => x.index)),
  })).sort((a, b) => b.touches - a.touches || a.minutesAgo - b.minutesAgo);
}

// HH/HL/LH/LL from the last two swing highs and lows, plus break flags.
// BOS: boundary close beyond the most recent swing high/low. CHoCH: a
// break against the prevailing sequence (up-sequence breaking down or
// vice versa). Readings only — continuation lost every backtest here.
export function marketStructure(swings, close) {
  const [prevHigh, lastHigh] = swings.highs.slice(-2);
  const [prevLow, lastLow] = swings.lows.slice(-2);
  const highSeq = prevHigh && lastHigh
    ? (lastHigh.price > prevHigh.price ? 'HH' : lastHigh.price < prevHigh.price ? 'LH' : 'EH') : null;
  const lowSeq = prevLow && lastLow
    ? (lastLow.price > prevLow.price ? 'HL' : lastLow.price < prevLow.price ? 'LL' : 'EL') : null;
  const sequence = highSeq && lowSeq ? `${highSeq}/${lowSeq}` : null;
  const bias = sequence === 'HH/HL' ? 'up' : sequence === 'LH/LL' ? 'down' : 'mixed';
  const bos = lastHigh && close > lastHigh.price ? 'up'
    : lastLow && close < lastLow.price ? 'down' : null;
  const choch = (bias === 'up' && bos === 'down') || (bias === 'down' && bos === 'up');
  return { sequence, bias, bos, choch,
    lastSwingHigh: lastHigh?.price ?? null, lastSwingLow: lastLow?.price ?? null };
}

export function bollinger(closes, period = 20, mult = 2) {
  const window = closes.slice(-period);
  if (window.length < period) return { percentB: null, z: null };
  const mean = window.reduce((a, b) => a + b, 0) / period;
  const sd = Math.sqrt(window.reduce((s, x) => s + (x - mean) ** 2, 0) / period);
  const close = closes.at(-1);
  return { percentB: sd ? round((close - (mean - mult * sd)) / (2 * mult * sd)) : null,
    z: sd ? round((close - mean) / sd) : null };
}

export function vwapDeviationAtr(candles, atr14, period = 60) {
  const window = candles.slice(-period);
  const volume = window.reduce((s, c) => s + (c.volume || 0), 0);
  if (!volume || !atr14) return null;
  const vwap = window.reduce((s, c) =>
    s + ((c.high + c.low + c.close) / 3) * (c.volume || 0), 0) / volume;
  return round((candles.at(-1).close - vwap) / atr14);
}

// One asset's chart reading at one exact boundary. Same candle hygiene
// as the live engine: exact boundary candle, 180 trailing closed
// candles, gaps and degenerate feeds explain themselves and never
// produce a reading built on a neighbour candle.
export function analyzeChart(candles, boundarySec) {
  const none = reason => ({ reading: null, signal: null, reason });
  if (boundarySec % 300 !== 0) return none('Not a 5-minute boundary.');
  const byTime = new Map((candles || [])
    .filter(c => [c.open, c.high, c.low, c.close].every(Number.isFinite))
    .map(c => [c.time, c]));
  if (!byTime.has(boundarySec - 60))
    return none('Boundary candle not published yet — no chart reading rather than a stale one.');
  const trailing = [...byTime.values()]
    .filter(c => c.time <= boundarySec - 60)
    .sort((a, b) => a.time - b.time).slice(-WINDOW_CANDLES);
  if (trailing.length < WINDOW_CANDLES)
    return none(`Only ${trailing.length} closed candles; the reading needs ${WINDOW_CANDLES}.`);
  if (trailing.at(-1).time - trailing[0].time > 190 * 60)
    return none('Gaps stretch the 180-candle window — no chart reading.');
  const degenerate = trailing.filter(c =>
    c.open === c.high && c.high === c.low && c.low === c.close).length;
  if (degenerate > trailing.length / 2)
    return none('Degenerate feed (open = high = low = close) — no price action to read.');

  const closes = trailing.map(c => c.close);
  const close = closes.at(-1);
  const atr14 = atr(trailing, 14), atr60 = atr(trailing, 60);
  const volRatio = atr60 ? round(atr14 / atr60) : null;
  const strength = Math.round(rsi(closes));
  const swings = swingPoints(trailing);
  const lastIndex = trailing.length - 1;
  const resistance = clusterLevels(swings.highs, atr14, lastIndex)
    .filter(l => l.price >= close - LEVEL_ZONE_ATR * atr14);
  const support = clusterLevels(swings.lows, atr14, lastIndex)
    .filter(l => l.price <= close + LEVEL_ZONE_ATR * atr14);
  const nearest = levels => levels.length
    ? [...levels].sort((a, b) => Math.abs(a.price - close) - Math.abs(b.price - close))[0]
    : null;
  const nearResistance = nearest(resistance), nearSupport = nearest(support);
  const levelView = level => level && ({
    price: round(level.price, 8), touches: level.touches,
    minutesAgo: level.minutesAgo,
    distanceAtr: atr14 ? round(Math.abs(level.price - close) / atr14) : null,
    tested: level.touches >= MIN_TOUCHES });
  const structure = marketStructure(swings, close);
  const regime = classifyRegime(trailing);
  const reading = {
    price: close, rsi: strength, volRatio,
    swingHighs: swings.highs.length, swingLows: swings.lows.length,
    resistance: levelView(nearResistance), support: levelView(nearSupport),
    structure: { ...structure,
      lastSwingHigh: round(structure.lastSwingHigh, 8),
      lastSwingLow: round(structure.lastSwingLow, 8) },
    bollinger: bollinger(closes),
    vwapDeviationAtr: vwapDeviationAtr(trailing, atr14),
    classification: regime.kind, regimeLabel: regime.label,
  };

  // The one frozen rule. At the level means inside the 0.25-ATR zone on
  // either side; through it by more than the zone is a break, and
  // breaks are logged, never faded.
  const atLevel = level => level && level.touches >= MIN_TOUCHES
    && Math.abs(level.price - close) <= LEVEL_ZONE_ATR * atr14;
  let signal = null, reason;
  const volOk = volRatio > VOL_RATIO_MIN;
  if (atLevel(nearResistance) && strength >= 65 && volOk)
    signal = { direction: 'PUT', level: levelView(nearResistance), levelKind: 'resistance' };
  else if (atLevel(nearSupport) && strength <= 35 && volOk)
    signal = { direction: 'CALL', level: levelView(nearSupport), levelKind: 'support' };
  if (signal) {
    signal = { ...signal, setup: CHART_SETUP.id, setupName: CHART_SETUP.name,
      indicator: CHART_SETUP.indicator,
      distanceAtr: signal.level.distanceAtr,
      reasons: [
        `Tested ${signal.levelKind} at ${signal.level.price} (${signal.level.touches} touches, last ${signal.level.minutesAgo} min ago), boundary close ${signal.level.distanceAtr}×ATR away — inside the 0.25×ATR zone`,
        `RSI ${strength} stretched into the level, volatility expanding (ATR14/ATR60 = ${volRatio} > ${VOL_RATIO_MIN})`,
        `Structure ${structure.sequence || 'unformed'} (${structure.bias})${structure.bos ? `, break of structure ${structure.bos}` : ''} — logged as a reading; the trade fades the level, it does not chase the break`,
        'Shadow only: never sent to Telegram, never alters a live RSI signal. Promotion needs 200 settled above 55.6% and Franklin\'s decision',
      ] };
    reason = null;
  } else if (!nearResistance && !nearSupport)
    reason = 'No support or resistance level in the 180-candle window — nothing to fade.';
  else if (!atLevel(nearResistance) && !atLevel(nearSupport)) {
    const near = [nearResistance, nearSupport].filter(Boolean)
      .sort((a, b) => Math.abs(a.price - close) - Math.abs(b.price - close))[0];
    reason = `Nearest level is ${round(Math.abs(near.price - close) / atr14)}×ATR away (${near.touches} touch${near.touches === 1 ? '' : 'es'}) — the rule only fades price at a tested level, within 0.25×ATR.`;
  } else if (!volOk)
    reason = `At a tested level with RSI ${strength}, but volatility isn't expanding (ATR14/ATR60 = ${volRatio ?? '—'}, needs > ${VOL_RATIO_MIN}).`;
  else
    reason = `At a tested level, but RSI ${strength} isn't stretched against it (needs ≤35 at support or ≥65 at resistance).`;
  return { reading, signal, reason };
}

// Correlation cap, same discipline as live tiers: at most two shadow
// signals per boundary, nearest level first. The rest keep their
// reading and an honest reason.
export function limitChartPerWindow(evaluated) {
  const firing = evaluated.filter(a => a.signal)
    .sort((a, b) => a.signal.distanceAtr - b.signal.distanceAtr);
  for (const asset of firing.slice(CHART_MAX_PER_WINDOW)) {
    asset.reason = `Qualified (${asset.signal.direction} at ${asset.signal.levelKind}), but ${firing.length} assets faded levels in the same window and only ${CHART_MAX_PER_WINDOW} are counted, nearest level first.`;
    asset.signal = null;
    asset.clustered = true;
  }
  return evaluated;
}

// --- Storage -------------------------------------------------------------
// Own tables, like forex: the shadow record can never contaminate the
// live tiers' tallies, and dropping the layer is dropping two tables.
const tablesReady = new WeakMap();
export function createChartTables(db) {
  if (!tablesReady.has(db)) {
    const work = (async () => {
      await db.query(`CREATE TABLE IF NOT EXISTS binary_chart_signals (
        id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
        asset VARCHAR(16) NOT NULL, direction ENUM('CALL','PUT') NOT NULL,
        entry_price DECIMAL(24,8) NOT NULL, reasons JSON DEFAULT NULL,
        reading JSON DEFAULT NULL,
        window_start DATETIME(3) NOT NULL, created_at DATETIME(3) NOT NULL,
        expires_at DATETIME(3) NOT NULL, exit_price DECIMAL(24,8) DEFAULT NULL,
        result ENUM('won','lost','draw') DEFAULT NULL,
        rsi INT DEFAULT NULL, vol_ratio DECIMAL(8,3) DEFAULT NULL,
        setup VARCHAR(48) NOT NULL DEFAULT 'chart-level-fade-1m',
        UNIQUE KEY uniq_chart_asset_window_setup (asset, window_start, setup),
        INDEX created (created_at)
      ) ENGINE=InnoDB`);
      await db.query(`CREATE TABLE IF NOT EXISTS binary_chart_state (
        id INT NOT NULL PRIMARY KEY, summary JSON DEFAULT NULL,
        updated_at DATETIME(3) NOT NULL
      ) ENGINE=InnoDB`);
    })().catch(error => { tablesReady.delete(db); throw error; });
    tablesReady.set(db, work);
  }
  return tablesReady.get(db);
}

const parseSummary = row => {
  if (!row) return null;
  try {
    return typeof row.summary === 'string' ? JSON.parse(row.summary) : row.summary;
  } catch { return null; }
};
const rowsOf = result => Array.isArray(result?.[0]) ? result[0] : [];

// One boundary's chart work, called by the cycle after crypto signals
// are stored and sent, from candles already fetched — no extra upstream
// calls, and a failure here returns a state instead of throwing, so it
// can never take a live signal down with it. A boundary already in the
// verdict history is returned as-is: reruns never double-count.
export async function runChartShadow(pool, { assets, candlesByPair,
    target, now = Date.now } = {}) {
  const boundaryAt = new Date(target).toISOString();
  try {
    await createChartTables(pool);
    const [stateRows] = await pool.execute(
      'SELECT summary FROM binary_chart_state WHERE id = 1');
    const previous = parseSummary(rowsOf([stateRows])[0]);
    if (previous?.verdictHistory?.some(v => v.boundaryAt === boundaryAt))
      return { state: 'already-checked', boundaryAt, stored: [],
        settledCount: 0, verdicts: previous.verdictHistory
          .find(v => v.boundaryAt === boundaryAt)?.assets || [] };

    // Settle pending shadow signals on the exact expiry candle.
    let settledCount = 0;
    const [expired] = await pool.execute(
      `SELECT id, asset, direction, entry_price, expires_at
       FROM binary_chart_signals
       WHERE result IS NULL AND expires_at <= UTC_TIMESTAMP(3)
       ORDER BY expires_at LIMIT 50`);
    for (const row of rowsOf([expired])) {
      const settled = settleExact(candlesByPair.get(row.asset), {
        direction: row.direction, entryPrice: row.entry_price,
        expiresAtMs: new Date(row.expires_at).getTime() });
      if (!settled) continue;
      const [updated] = await pool.execute(
        'UPDATE binary_chart_signals SET result=?, exit_price=? WHERE id=? AND result IS NULL',
        [settled.result, settled.exit, row.id]);
      if (updated.affectedRows) settledCount++;
    }

    const evaluated = limitChartPerWindow(assets.map(asset => {
      const candles = candlesByPair.get(asset.pair);
      if (!candles?.length)
        return { pair: asset.pair, reading: null, signal: null,
          reason: 'Price feed unavailable — no chart reading this boundary.' };
      return { pair: asset.pair, ...analyzeChart(candles, target / 1000) };
    }));

    const stored = [];
    const entryAt = new Date(target), expiresAt = new Date(target + 60000);
    for (const asset of evaluated) {
      if (!asset.signal) continue;
      const [insert] = await pool.execute(
        `INSERT IGNORE INTO binary_chart_signals
         (asset, direction, entry_price, reasons, reading, window_start,
          created_at, expires_at, rsi, vol_ratio, setup)
         VALUES (?, ?, ?, ?, ?, ?, UTC_TIMESTAMP(3), ?, ?, ?, ?)`,
        [asset.pair, asset.signal.direction, asset.reading.price,
         JSON.stringify(asset.signal.reasons), JSON.stringify(asset.reading),
         entryAt, expiresAt, asset.reading.rsi, asset.reading.volRatio,
         CHART_SETUP.id]);
      if (insert.affectedRows)
        stored.push({ pair: asset.pair, direction: asset.signal.direction,
          setup: CHART_SETUP.id, levelKind: asset.signal.levelKind,
          level: asset.signal.level, distanceAtr: asset.signal.distanceAtr,
          entryAt: entryAt.toISOString(), expiresAt: expiresAt.toISOString() });
    }

    const verdict = { boundaryAt, checkedAt: new Date(now()).toISOString(),
      assets: evaluated.map(a => ({ pair: a.pair,
        direction: a.signal?.direction ?? null,
        clustered: Boolean(a.clustered),
        reading: a.reading, reason: a.signal ? null : a.reason })) };
    const history = [verdict, ...(previous?.verdictHistory || [])
      .filter(v => v.boundaryAt !== boundaryAt)]
      .sort((a, b) => Date.parse(b.boundaryAt) - Date.parse(a.boundaryAt))
      .slice(0, 12);
    // Missed boundaries counted from gaps between consecutive verdicts
    // in the kept history — a dropped cycle is a counted event, not a
    // silent hole. Only gaps inside the history window can be counted,
    // and the page says exactly that.
    let missedBoundaries = 0;
    for (let i = 0; i + 1 < history.length; i++) {
      const gap = Math.round((Date.parse(history[i].boundaryAt)
        - Date.parse(history[i + 1].boundaryAt)) / 300000) - 1;
      if (gap > 0) missedBoundaries += gap;
    }
    const summary = { boundaryAt, checkedAt: verdict.checkedAt,
      verdictHistory: history, missedBoundaries,
      assets: verdict.assets };
    await pool.execute(
      `INSERT INTO binary_chart_state (id, summary, updated_at)
       VALUES (1, ?, UTC_TIMESTAMP(3))
       ON DUPLICATE KEY UPDATE summary=VALUES(summary), updated_at=UTC_TIMESTAMP(3)`,
      [JSON.stringify(summary)]);
    return { state: 'checked', boundaryAt, stored, settledCount,
      verdicts: verdict.assets, missedBoundaries };
  } catch (error) {
    console.warn('Chart shadow check failed:', error.code || error.message || 'internal');
    return { state: 'error', boundaryAt, stored: [], settledCount: 0,
      verdicts: [], error: 'Chart shadow check failed this boundary; live signals are unaffected.' };
  }
}

export function chartTally(rows) {
  const won = rows.filter(r => r.result === 'won').length;
  const lost = rows.filter(r => r.result === 'lost').length;
  const draws = rows.filter(r => r.result === 'draw').length;
  const winRate = won + lost ? round(won / (won + lost) * 100, 1) : null;
  return { won, lost, draws, n: won + lost, winRate,
    aboveBreakEven: winRate == null ? null : winRate > CHART_PROMOTION.breakEven,
    units: round(won * 0.8 - lost, 2) };
}

// Page + public-stats read model. No session fields exist in this layer
// at all, so none can leak.
export async function readChartState(pool, { now = Date.now } = {}) {
  await createChartTables(pool);
  const [stateRows] = await pool.execute(
    'SELECT summary FROM binary_chart_state WHERE id = 1');
  const summary = parseSummary(rowsOf([stateRows])[0]);
  const [settledRows] = await pool.execute(
    `SELECT asset, direction, result, window_start, expires_at, rsi
     FROM binary_chart_signals WHERE result IS NOT NULL
     ORDER BY expires_at DESC`);
  const [pendingRows] = await pool.execute(
    'SELECT COUNT(*) AS n FROM binary_chart_signals WHERE result IS NULL');
  const [historyRows] = await pool.execute(
    `SELECT asset, direction, result, window_start, expires_at, rsi, reading
     FROM binary_chart_signals ORDER BY window_start DESC LIMIT 10`);
  const settled = rowsOf([settledRows]);
  const record = chartTally(settled);
  const byAsset = Object.fromEntries(
    [...new Set(settled.map(r => r.asset))]
      .map(a => [a, chartTally(settled.filter(r => r.asset === a))]));
  const lastBoundaryAt = summary?.boundaryAt ?? null;
  return {
    setup: CHART_SETUP.id, name: CHART_SETUP.name,
    indicator: CHART_SETUP.indicator, rule: CHART_RULE,
    state: lastBoundaryAt ? 'shadow' : 'awaiting-first-boundary',
    lastBoundaryAt, checkedAt: summary?.checkedAt ?? null,
    staleAfterMinutes: 15,
    missedBoundaries: summary?.missedBoundaries ?? 0,
    assets: summary?.assets || [],
    verdictHistory: summary?.verdictHistory || [],
    record, byAsset,
    pending: Number(rowsOf([pendingRows])[0]?.n) || 0,
    promotion: { ...CHART_PROMOTION, settled: record.n,
      eligible: record.n >= CHART_PROMOTION.needed && record.aboveBreakEven },
    history: rowsOf([historyRows]).map(h => ({
      asset: h.asset, direction: h.direction, result: h.result,
      window_start: h.window_start instanceof Date
        ? h.window_start.toISOString() : h.window_start,
      expires_at: h.expires_at instanceof Date
        ? h.expires_at.toISOString() : h.expires_at,
      rsi: h.rsi })),
    note: 'Shadow only — never sent to Telegram and never alters a live RSI signal. Structure breaks (BOS/CHoCH) are logged as readings, not traded: continuation lost every backtest at this horizon. Settlement is the exact Coinbase candle 60 seconds after entry; a Pocket Option OTC quote is a different price.',
    generatedAt: new Date(now()).toISOString(),
  };
}
