# Chart-structure shadow layer (2026-12-25)

Franklin asked "Can voltron analyze charts" and ordered the shadow
layer built ("Do it", 17:02 WAT). Template consulted first: 1-minute
candles, 1-minute expiry, 5-minute boundaries, break-even 55.6% at 80%
payout. No longer timeframe is read.

## What it reads, every boundary, per crypto asset

From the trailing 180 closed 1-minute candles already fetched for the
live engine (no extra upstream calls): confirmed fractal swing
highs/lows (k=2, never the last two candles — no repainting),
support/resistance levels clustered within 0.25×ATR(14) with touches
and recency, distance to nearest level in ATR units, market structure
sequence (HH/HL/LH/LL), BOS/CHoCH flags, Bollinger(20,2) %B and
z-score, VWAP(60) deviation in ATR, range-vs-trend classification.
Every boundary logs a verdict per asset including no-level and
feed-error cases; gaps in the verdict history are counted as missed
boundaries on the page.

## The one shadow rule: `chart-level-fade-1m`

Pre-registered before evaluation
(`~/workspace/voltron-trader-chart/PREREGISTRATION.md`): boundary close
within 0.25×ATR(14) of a tested level (≥2 touches), RSI stretched
against it (≤35 at support → CALL, ≥65 at resistance → PUT),
ATR14/ATR60 > 1.2, max 2 per boundary nearest level first. Mean
reversion is the only family that has won at this horizon; structure
breaks are logged as readings and never traded.

Backtest (Coinbase 1m BTC/ETH/SOL/XRP, cached rebuild data): train
52.6% (163–147–7, n=310), holdout 59.1% (199–138–7, n=337), pooled
56.0% (n=647), ~5.5 signals/day. The train/holdout swing is a noise
warning; the forward record decides.

## Boundaries of the layer

- Shadow only: own tables (`binary_chart_signals`,
  `binary_chart_state`), never Telegram, never gates or alters a live
  RSI signal, never touches Franklin's switch. It runs after crypto
  signals are stored/sent/retried and returns a state instead of
  throwing, so a chart failure cannot take a live signal down.
- Promotion bar: 200 settled above 55.6% earns a promotion decision;
  Franklin decides, nothing auto-switches, and the Pocket Option OTC
  quote question must be answered before any Telegram promotion.
- Public stats (`/api/binary/stats`) expose the same read model as the
  trader page under `chart`. No session fields exist in this layer.
- Settlement: exact Coinbase candle closing 60s after entry; missing
  candle stays pending, never fabricated.
