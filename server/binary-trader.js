// Binary Expert Trader: short-expiry direction signals for Pocket Option /
// Binomo style trades, computed from real spot prices (Coinbase public
// candles). A signal only fires when trend, momentum and RSI agree; otherwise
// the honest answer is "no signal". Signals are educational market analysis,
// not financial advice and never a guarantee. OTC prices inside Pocket
// Option / Binomo can differ from the spot reference price used here, and no
// trade is placed automatically on either platform.
import express from 'express';
import { cached } from './cache.js';

export const BINARY_ASSETS = Object.freeze([
  { pair: 'BTC/USD', product: 'BTC-USD', kind: 'crypto' },
  { pair: 'ETH/USD', product: 'ETH-USD', kind: 'crypto' },
  { pair: 'SOL/USD', product: 'SOL-USD', kind: 'crypto' },
  { pair: 'XRP/USD', product: 'XRP-USD', kind: 'crypto' },
  { pair: 'EUR/USD', product: 'EURUSD=X', kind: 'forex' },
  { pair: 'GBP/USD', product: 'GBPUSD=X', kind: 'forex' },
  { pair: 'USD/JPY', product: 'USDJPY=X', kind: 'forex' },
  { pair: 'AUD/USD', product: 'AUDUSD=X', kind: 'forex' },
  { pair: 'XAU/USD', product: 'GC=F', kind: 'forex' },
]);
export const EXPIRY_MINUTES = 5;
const MIN_CONFIDENCE = 65;

const ema = (values, period) => {
  const k = 2 / (period + 1);
  return values.reduce((acc, v, i) => (i === 0 ? v : v * k + acc * (1 - k)), values[0]);
};

export function rsi(closes, period = 14) {
  if (closes.length <= period) return null;
  // Wilder smoothing, the standard RSI.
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
  if (!losses) return 100;
  return 100 - 100 / (1 + gains / losses);
}

// candles: oldest-first [{ time, close }] one-minute candles.
export function evaluateAsset(pair, candles, kind = 'crypto') {
  const closes = candles.map(c => Number(c.close)).filter(Number.isFinite);
  if (closes.length < 30) return { pair, price: closes.at(-1) ?? null, signal: null, reason: 'Not enough price history yet.' };
  const price = closes.at(-1);
  const fast = ema(closes.slice(-40), 9);
  const slow = ema(closes.slice(-60), 21);
  const momentum = (price / closes.at(-6) - 1) * 100; // 5-minute move, %
  const strength = rsi(closes);
  const trendUp = fast > slow && price > slow;
  const trendDown = fast < slow && price < slow;

  const votes = [];
  if (trendUp) votes.push({ direction: 'CALL', reason: 'Uptrend: fast EMA above slow EMA, price above both' });
  if (trendDown) votes.push({ direction: 'PUT', reason: 'Downtrend: fast EMA below slow EMA, price below both' });
  const momentumFloor = kind === 'forex' ? 0.008 : 0.02;
  if (momentum > momentumFloor) votes.push({ direction: 'CALL', reason: `5-minute momentum +${momentum.toFixed(3)}%` });
  if (momentum < -momentumFloor) votes.push({ direction: 'PUT', reason: `5-minute momentum ${momentum.toFixed(3)}%` });
  if (strength != null && strength >= 50 && strength <= 75)
    votes.push({ direction: 'CALL', reason: `RSI ${strength.toFixed(0)}: buyers in control, not overbought` });
  if (strength != null && strength <= 50 && strength >= 25)
    votes.push({ direction: 'PUT', reason: `RSI ${strength.toFixed(0)}: sellers in control, not oversold` });

  const calls = votes.filter(v => v.direction === 'CALL');
  const puts = votes.filter(v => v.direction === 'PUT');
  const [direction, aligned] = calls.length >= puts.length ? ['CALL', calls] : ['PUT', puts];
  const confidence = Math.round(aligned.length / 3 * 100);
  const signal = aligned.length === 3 && confidence >= MIN_CONFIDENCE
    ? { direction, confidence, reasons: aligned.map(v => v.reason) } : null;
  return {
    pair, kind, price, rsi: strength == null ? null : Math.round(strength),
    momentum: Number(momentum.toFixed(3)), trend: trendUp ? 'up' : trendDown ? 'down' : 'sideways',
    signal, reason: signal ? null : 'Indicators do not agree yet — no signal.',
  };
}

export async function fetchCandles(product, fetcher = fetch) {
  const res = await fetcher(
    `https://api.exchange.coinbase.com/products/${product}/candles?granularity=60`,
    { headers: { Accept: 'application/json', 'User-Agent': 'Voltron' }, signal: AbortSignal.timeout(10000) });
  if (!res.ok) throw Object.assign(new Error(`Price feed unavailable for ${product}`), { status: 502 });
  const rows = await res.json();
  // Coinbase: [time, low, high, open, close, volume], newest first.
  return rows.map(([time, , , , close]) => ({ time, close })).reverse();
}

export async function fetchForexCandles(symbol, fetcher = fetch) {
  const res = await fetcher(
    `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?interval=1m&range=1d`,
    { headers: { Accept: 'application/json', 'User-Agent': 'Mozilla/5.0' }, signal: AbortSignal.timeout(10000) });
  if (!res.ok) throw Object.assign(new Error(`Price feed unavailable for ${symbol}`), { status: 502 });
  const body = await res.json();
  const result = body?.chart?.result?.[0];
  const times = result?.timestamp || [];
  const closes = result?.indicators?.quote?.[0]?.close || [];
  return times.map((time, i) => ({ time, close: closes[i] })).filter(c => Number.isFinite(c.close)).slice(-120);
}

export async function createBinaryTables(db) {
  await db.query(`CREATE TABLE IF NOT EXISTS binary_signals (
    id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
    asset VARCHAR(16) NOT NULL, direction ENUM('CALL','PUT') NOT NULL,
    entry_price DECIMAL(24,8) NOT NULL, confidence INT NOT NULL,
    reasons JSON DEFAULT NULL, window_start DATETIME(3) NOT NULL,
    created_at DATETIME(3) NOT NULL, expires_at DATETIME(3) NOT NULL,
    exit_price DECIMAL(24,8) DEFAULT NULL,
    result ENUM('won','lost','draw') DEFAULT NULL,
    notified BOOLEAN NOT NULL DEFAULT FALSE,
    UNIQUE (asset, window_start), INDEX created (created_at)
  ) ENGINE=InnoDB`);
}

const decode = value => typeof value === 'string' ? JSON.parse(value) : value;

export function binaryRouter({ pool, telegram = null, fetcher = fetch, now = Date.now }) {
  const router = express.Router();
  const wrap = fn => (req, res, next) => fn(req, res).catch(next);
  let schemaReady = null;
  router.use((req, res, next) => {
    schemaReady ??= createBinaryTables(pool).catch(error =>
      console.warn('Binary signals schema unavailable:', error.code || 'internal'));
    schemaReady.then(() => next(), next);
  });

  async function settleExpired(assets) {
    const [rows] = await pool.execute(
      `SELECT id, asset, direction, entry_price FROM binary_signals
       WHERE result IS NULL AND expires_at <= UTC_TIMESTAMP(3) ORDER BY expires_at LIMIT 20`);
    for (const row of rows) {
      const current = assets.find(a => a.pair === row.asset);
      if (!current?.price) continue;
      const entry = Number(row.entry_price);
      const result = current.price === entry ? 'draw'
        : (row.direction === 'CALL') === (current.price > entry) ? 'won' : 'lost';
      await pool.execute(
        'UPDATE binary_signals SET result=?, exit_price=? WHERE id=? AND result IS NULL',
        [result, current.price, row.id]);
    }
  }

  async function dropSignal(signal) {
    if (!telegram) return;
    const { formatBinarySignalMessage } = await import('./telegram.js');
    const [chats] = await pool.execute(
      'SELECT DISTINCT telegram_chat_id FROM automation_settings WHERE telegram_chat_id IS NOT NULL LIMIT 100');
    for (const { telegram_chat_id } of chats) {
      await telegram.send(telegram_chat_id, formatBinarySignalMessage(signal))
        .catch(error => console.warn('Binary signal Telegram drop failed:', error.code || 'internal'));
    }
  }

  router.get('/signals', wrap(async (req, res) => {
    const evaluated = await Promise.allSettled(BINARY_ASSETS.map(asset =>
      cached('binary:' + asset.product, { ttlSeconds: 25, staleSeconds: 300 }, async () => {
        const candles = asset.kind === 'forex'
          ? await fetchForexCandles(asset.product, fetcher)
          : await fetchCandles(asset.product, fetcher);
        return evaluateAsset(asset.pair, candles, asset.kind);
      })));
    const assets = evaluated.map((result, i) => result.status === 'fulfilled' ? result.value
      : { pair: BINARY_ASSETS[i].pair, kind: BINARY_ASSETS[i].kind, price: null, signal: null, reason: 'Price feed unavailable right now.' });
    await settleExpired(assets).catch(() => {});

    // One signal per asset per 5-minute window; new ones drop in Telegram.
    const windowStart = new Date(Math.floor(now() / (EXPIRY_MINUTES * 60000)) * EXPIRY_MINUTES * 60000);
    for (const asset of assets) {
      if (!asset.signal) continue;
      const expiresAt = new Date(now() + EXPIRY_MINUTES * 60000);
      const [insert] = await pool.execute(
        `INSERT IGNORE INTO binary_signals
         (asset, direction, entry_price, confidence, reasons, window_start, created_at, expires_at)
         VALUES (?, ?, ?, ?, ?, ?, UTC_TIMESTAMP(3), ?)`,
        [asset.pair, asset.signal.direction, asset.price, asset.signal.confidence,
         JSON.stringify(asset.signal.reasons), windowStart, expiresAt]);
      asset.signal.expiresAt = expiresAt.toISOString();
      if (insert.affectedRows) {
        await pool.execute('UPDATE binary_signals SET notified=1 WHERE id=?', [insert.insertId]);
        void dropSignal({ ...asset, expiresAt });
      }
    }

    const [history] = await pool.execute(
      `SELECT asset, direction, entry_price, exit_price, confidence, reasons,
              created_at, expires_at, result FROM binary_signals
       ORDER BY created_at DESC LIMIT 20`);
    const settled = history.filter(h => h.result);
    res.json({
      generatedAt: new Date(now()).toISOString(), expiryMinutes: EXPIRY_MINUTES,
      platforms: ['Pocket Option', 'Binomo'], assets,
      history: history.map(h => ({ ...h, reasons: decode(h.reasons) })),
      record: {
        settled: settled.length,
        won: settled.filter(h => h.result === 'won').length,
        lost: settled.filter(h => h.result === 'lost').length,
      },
      disclaimer: 'Educational signals from spot prices, not financial advice. Pocket Option and Binomo OTC prices can differ, binary trades can lose the full stake, and no trade is placed for you.',
    });
  }));

  return router;
}
