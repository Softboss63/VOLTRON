// Real 15-second and 30-second candles for the Binary Expert Trader,
// bucketed from Coinbase public trades (2026-12-19).
//
// Franklin asked for 1-minute measurement with 15s/30s confirmation. The
// engine already measured everything on closed 1-minute Coinbase candles
// (granularity=60); what it didn't have was anything below a minute.
// Coinbase doesn't publish sub-minute candles, so these are built from the
// actual trades endpoint — every bucket is the trades that printed in
// that exact window, with the trade count shown. Nothing is interpolated
// from the 1-minute candle, and a window with no trades reads as no data,
// not as a flat candle someone invented.
//
// Confirmation semantics, frozen before any outcome was looked at: the
// fade signal wants a snapback, so a sub-minute candle confirms when it
// already moved in the signal's direction into the boundary (green for a
// CALL, red for a PUT; flat confirms nothing). Both candles aligned is
// "confirmed", one is "partial", neither is "unconfirmed". Whether that
// state actually predicts anything is an empirical question — see
// docs/binary-trader-1m-tiered.md — so the state is logged on every
// signal and tallied live, and it only ever gates signals if evidence
// says it should.

export const SUBMINUTE_SECONDS = Object.freeze([15, 30]);

const tradeMs = trade => trade.timeMs;

// One exact bucket [endSec-seconds, endSec). Trades at or after endSec are
// excluded, which is what keeps a boundary reading free of lookahead: the
// signal fires at the boundary, so its confirmation may only use trades
// that printed before it.
export function bucketCandle(trades, endSec, seconds) {
  const startMs = (endSec - seconds) * 1000;
  const endMs = endSec * 1000;
  const rows = (trades || [])
    .filter(t => tradeMs(t) >= startMs && tradeMs(t) < endMs
      && Number.isFinite(t.price) && t.price > 0)
    .sort((a, b) => tradeMs(a) - tradeMs(b) || (a.id ?? 0) - (b.id ?? 0));
  if (!rows.length) return null;
  const open = rows[0].price;
  const close = rows.at(-1).price;
  const high = Math.max(...rows.map(t => t.price));
  const low = Math.min(...rows.map(t => t.price));
  const bps = value => Number((value / open * 10000).toFixed(2));
  return {
    seconds,
    startAt: new Date(startMs).toISOString(),
    endAt: new Date(endMs).toISOString(),
    open, high, low, close,
    trades: rows.length,
    volume: Number(rows.reduce((sum, t) => sum + (Number(t.size) || 0), 0).toFixed(8)),
    direction: close > open ? 'up' : close < open ? 'down' : 'flat',
    bodyBps: bps(close - open),
    rangeBps: bps(high - low),
    // Momentum inside the bucket: where the close sits in the range, and
    // the signed body as a share of it. A green candle closing at its high
    // is a different reading from one that spiked and gave it all back.
    closePosition: high === low ? 0.5 : Number(((close - low) / (high - low)).toFixed(3)),
    bodyShare: high === low ? 0 : Number((Math.abs(close - open) / (high - low)).toFixed(3)),
  };
}

// The readings as of one reference second (a signal boundary, or the last
// completed 15s mark for a mid-minute display refresh).
export function subminuteReadings(trades, referenceSec, { source = 'Coinbase public trades' } = {}) {
  const candles = Object.fromEntries(SUBMINUTE_SECONDS.map(seconds =>
    [`s${seconds}`, bucketCandle(trades, referenceSec, seconds)]));
  return {
    source,
    asOf: new Date(referenceSec * 1000).toISOString(),
    ...candles,
    available: Boolean(candles.s15 || candles.s30),
  };
}

export function confirmationFor(readings, direction) {
  if (!readings || (!readings.s15 && !readings.s30))
    return { state: 'no-data', aligned: { s15: null, s30: null },
      label: 'No sub-minute trades in the window, so there is no 15s/30s reading to confirm with.' };
  const want = direction === 'CALL' ? 'up' : 'down';
  const aligned = Object.fromEntries(SUBMINUTE_SECONDS.map(seconds => {
    const candle = readings[`s${seconds}`];
    return [`s${seconds}`, candle ? candle.direction === want : null];
  }));
  const known = Object.values(aligned).filter(v => v !== null);
  const yes = known.filter(Boolean).length;
  const state = yes === 2 ? 'confirmed' : yes === 1 ? 'partial'
    : known.length ? 'unconfirmed' : 'no-data';
  const describe = seconds => {
    const candle = readings[`s${seconds}`];
    return candle
      ? `${seconds}s ${candle.direction} ${candle.bodyBps > 0 ? '+' : ''}${candle.bodyBps}bps (${candle.trades} trades)`
      : `${seconds}s no trades`;
  };
  return { state, aligned,
    label: `${state[0].toUpperCase()}${state.slice(1)} — ${describe(15)}, ${describe(30)} into the boundary.` };
}

// Coinbase public trades, newest first, 1000 a page. One page covers a
// few minutes of BTC and far longer for the quieter assets; in a violent
// stretch it might not reach back over the whole 30s window, so this
// paginates with the `after` cursor until the window is covered, three
// pages at most. The cycle calls this once per asset per minute, which
// sits far inside Coinbase's public rate limit.
export async function fetchTrades(product, fetcher = fetch, referenceSec) {
  const needFromMs = (referenceSec - 60) * 1000;
  const trades = [];
  let after = null;
  for (let page = 0; page < 3; page++) {
    const res = await fetcher(
      `https://api.exchange.coinbase.com/products/${product}/trades?limit=1000`
      + (after != null ? `&after=${after}` : ''),
      { headers: { Accept: 'application/json', 'User-Agent': 'Voltron' },
        signal: AbortSignal.timeout(8000) });
    if (!res.ok) throw Object.assign(new Error(`Trades feed unavailable for ${product}`), { status: 502 });
    const rows = await res.json();
    if (!Array.isArray(rows)) break;
    const parsed = rows.filter(r => r && typeof r === 'object' && !Array.isArray(r) && r.time)
      .map(r => ({ id: Number(r.trade_id), timeMs: Date.parse(r.time),
        price: Number(r.price), size: Number(r.size), side: r.side }))
      .filter(t => Number.isFinite(t.timeMs) && Number.isFinite(t.price));
    trades.push(...parsed);
    if (parsed.length < 1000) break;
    const oldest = Math.min(...parsed.map(t => t.timeMs));
    if (oldest <= needFromMs) break;
    after = Math.min(...parsed.map(t => t.id));
  }
  return trades;
}
