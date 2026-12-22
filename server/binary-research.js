// Shadow research: order-flow imbalance (2026-12-22, Franklin approved).
//
// Coinbase's public trades endpoint serves only recent trades, so there
// is no honest historical backtest for this candidate on the engine's
// own venue. Instead the pre-registered rule collects forward in
// shadow: every boundary check is recorded, signals settle against the
// exact expiry candle, and the record builds beside RSI. It never
// touches Telegram, never gates or alters a live signal, and promotion
// needs 200 settled shadow signals above break-even plus Franklin's
// word. The other four research families were backtested and rejected;
// see docs/binary-research-2026-12-22.md.

export const ORDERFLOW_SETUP = Object.freeze({
  id: 'research-orderflow-1m',
  name: 'Order-flow imbalance (research)',
  indicator: Object.freeze({ colorName: 'purple', fill: '#4c1d95',
    text: '#ffffff', border: '#7c3aed', emoji: '🟣' }),
  imbalanceMin: 0.6,
  volumeMultiple: 3,
  windowSeconds: 15,
  promotionBar: 200,
});

// Taker flow in [boundary-15s, boundary). Coinbase `side` is the maker
// side, so a trade with side 'sell' was a taker buy. The volume gate
// compares the final 15s against the median of the four preceding 15s
// buckets, so "unusual flow" is measured against the asset's own last
// minute, not a fixed size that fits BTC and starves XRP.
export function orderFlowReading(trades, boundarySec) {
  const bucket = (fromSec, toSec) => {
    let buy = 0, sell = 0, count = 0;
    for (const t of trades || []) {
      if (t.timeMs < fromSec * 1000 || t.timeMs >= toSec * 1000) continue;
      const size = Number(t.size) || 0;
      if (t.side === 'sell') buy += size;
      else if (t.side === 'buy') sell += size;
      else continue;
      count++;
    }
    return { buy, sell, total: buy + sell, count };
  };
  const last = bucket(boundarySec - 15, boundarySec);
  const prior = [1, 2, 3, 4].map(k =>
    bucket(boundarySec - 15 * (k + 1), boundarySec - 15 * k).total)
    .sort((a, b) => a - b);
  const medianPrior = (prior[1] + prior[2]) / 2;
  const imbalance = last.total > 0 ? (last.buy - last.sell) / last.total : null;
  const volumeGate = medianPrior > 0
    && last.total >= ORDERFLOW_SETUP.volumeMultiple * medianPrior;
  const direction = imbalance != null && volumeGate
    && Math.abs(imbalance) >= ORDERFLOW_SETUP.imbalanceMin
    ? (imbalance > 0 ? 'CALL' : 'PUT') : null;
  return { imbalance: imbalance == null ? null : Number(imbalance.toFixed(3)),
    buyVolume: last.buy, sellVolume: last.sell, totalVolume: last.total,
    trades: last.count, medianPriorVolume: medianPrior,
    volumeGate, direction };
}

export async function createResearchTables(db) {
  await db.query(`CREATE TABLE IF NOT EXISTS binary_research_signals (
    id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
    setup VARCHAR(40) NOT NULL, asset VARCHAR(16) NOT NULL,
    direction ENUM('CALL','PUT') DEFAULT NULL,
    entry_price DECIMAL(24,8) DEFAULT NULL,
    exit_price DECIMAL(24,8) DEFAULT NULL,
    result ENUM('won','lost','draw') DEFAULT NULL,
    window_start DATETIME(3) NOT NULL, expires_at DATETIME(3) NOT NULL,
    imbalance DECIMAL(6,3) DEFAULT NULL,
    buy_volume DECIMAL(24,8) DEFAULT NULL,
    sell_volume DECIMAL(24,8) DEFAULT NULL,
    median_prior_volume DECIMAL(24,8) DEFAULT NULL,
    trade_count INT DEFAULT NULL,
    UNIQUE (setup, asset, window_start), INDEX created (window_start)
  ) ENGINE=InnoDB`);
}

// Record one boundary's checks (signal or not) so a quiet collector is
// visibly alive and its frequency is measurable, not guessed.
export async function recordOrderFlowChecks(pool, { boundaryMs, readings }) {
  const stored = [];
  for (const r of readings) {
    const [insert] = await pool.execute(
      `INSERT IGNORE INTO binary_research_signals
       (setup, asset, direction, entry_price, window_start, expires_at,
        imbalance, buy_volume, sell_volume, median_prior_volume, trade_count)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [ORDERFLOW_SETUP.id, r.pair, r.reading.direction,
       r.reading.direction ? r.price : null,
       new Date(boundaryMs), new Date(boundaryMs + 60000),
       r.reading.imbalance, r.reading.buyVolume, r.reading.sellVolume,
       r.reading.medianPriorVolume, r.reading.trades]);
    if (insert.affectedRows && r.reading.direction)
      stored.push({ pair: r.pair, direction: r.reading.direction,
        setup: ORDERFLOW_SETUP.id, imbalance: r.reading.imbalance,
        shadow: true });
  }
  return stored;
}

const tally = rows => {
  const won = rows.filter(r => r.result === 'won').length;
  const lost = rows.filter(r => r.result === 'lost').length;
  const draws = rows.filter(r => r.result === 'draw').length;
  const n = won + lost;
  return { won, lost, draws, n,
    winRate: n ? Number((won / n * 100).toFixed(1)) : null,
    aboveBreakEven: n ? won / n * 100 > 55.6 : null,
    units: Number((won * 0.8 - lost).toFixed(2)) };
};

export async function readResearchState(pool, { now = Date.now } = {}) {
  await createResearchTables(pool);
  const [rows] = await pool.execute(
    `SELECT asset, direction, entry_price, exit_price, result, window_start,
            expires_at, imbalance, trade_count
     FROM binary_research_signals WHERE setup = ?
     ORDER BY window_start DESC LIMIT 500`, [ORDERFLOW_SETUP.id]);
  const all = Array.isArray(rows) ? rows : [];
  const signals = all.filter(r => r.direction);
  const settled = signals.filter(r => r.result);
  const iso = v => v == null ? null : new Date(v).toISOString();
  return {
    state: 'shadow-research',
    setup: ORDERFLOW_SETUP.id,
    name: ORDERFLOW_SETUP.name,
    indicator: ORDERFLOW_SETUP.indicator,
    rule: 'Taker buy/sell imbalance of at least 0.6 in the final 15 seconds before a 5-minute boundary, on at least 3× the median volume of the preceding four 15-second buckets, traded with the imbalance for 1 minute.',
    note: 'Research only. Coinbase serves no historical trade archive, so this candidate has no backtest — its record is being collected forward in shadow. It never reaches Telegram and never alters a live RSI signal. Promotion needs 200 settled shadow signals above the 55.6% break-even and Franklin\u2019s word.',
    promotion: { bar: ORDERFLOW_SETUP.promotionBar,
      settled: tally(settled).n,
      remaining: Math.max(0, ORDERFLOW_SETUP.promotionBar - tally(settled).n) },
    record: tally(settled),
    pending: signals.filter(r => !r.result).length,
    checks: all.length,
    lastCheckAt: all.length ? iso(all[0].window_start) : null,
    recent: signals.slice(0, 10).map(r => ({ pair: r.asset,
      direction: r.direction, imbalance: r.imbalance == null ? null : Number(r.imbalance),
      entryPrice: r.entry_price == null ? null : Number(r.entry_price),
      exitPrice: r.exit_price == null ? null : Number(r.exit_price),
      result: r.result, windowStart: iso(r.window_start),
      expiresAt: iso(r.expires_at) })),
    generatedAt: new Date(now()).toISOString(),
  };
}
