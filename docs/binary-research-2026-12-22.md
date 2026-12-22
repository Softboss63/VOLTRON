# Shadow research programme — results (2026-12-22)

Franklin approved 15:47 WAT. Rules pre-registered in PREREGISTRATION.md
before any candidate was evaluated. Data: Coinbase 1m BTC/ETH/SOL/XRP,
train 2026-08-21..10-20, holdout 2026-10-20..12-19, 5-minute
boundaries, entry at boundary close, 1-minute expiry, break-even 55.6%.

## Simple answer

**No backtestable candidate cleared break-even in holdout, so none of
them earned shadow.** The one candidate with no honest backtest —
order-flow imbalance — now collects forward in shadow (purple,
page-visible, never Telegram), because Coinbase serves no historical
trade archive to test it on. Live RSI signals are untouched.

## Results

| Candidate | Train | Holdout | /day | Latency (5m move) | RSI overlap | Incremental holdout | Verdict |
|---|---|---|---|---|---|---|---|
| VWAP deviation fade (≥2 ATR from 60m VWAP) | 55.4% n=5,389 | 54.2% n=4,864 | 83.2 | 1.66 ATR | 67.0% | 52.3% n=1,587 | Rejected — below break-even, mostly duplicates RSI, incremental subset worse |
| Stochastic/Williams %R extremes (≤10/≥90) | 55.2% n=1,651 | 55.0% n=1,287 | 22.0 | 2.36 ATR | 70.9% | 56.1% n=371 | Rejected — headline below break-even; incremental cell is exactly the kind of lone ~56% multiple testing produces |
| Liquidity sweep fade (20m high/low) | 56.1% n=692 | 53.9% n=532 | 9.1 | 1.89 ATR | 71.0% | 47.7% n=153 | Rejected — train edge did not survive holdout |
| Cross-asset lead-lag (BTC impulse ≥1.5 ATR) | 46.4% n=478 | 50.3% n=197 | 3.6 | 1.49 ATR | 4.1% | 51.1% n=188 | Rejected — alts do not follow BTC into the next minute; if anything they revert |
| Order-flow imbalance | — | — | collecting | final-15s flow | — | — | Forward shadow only; no backtest claim |

Multiple-testing honesty: five families were tested. The stochastic
incremental subset (56.1%, n=371) is not evidence of an edge — with
this many cells, one landing near 56% by chance is expected, and its
headline rule failed the pre-registered bar. It was not promoted, and
no threshold scan was used to rescue any candidate.

## What shipped

Order-flow shadow collector (`research-orderflow-1m`, purple):
taker imbalance ≥0.6 in the final 15 seconds before a boundary on
≥3× median prior-15s-bucket volume, traded with the flow, 1-minute
expiry, settled on the exact candle, own table and forward record on
the trader page and in public stats. Every boundary check is recorded
so frequency and collector health are measurable. No Telegram path
exists for these rows; live RSI behaviour is unchanged.

## What would earn promotion

200 settled shadow signals above 55.6% — then Franklin decides.
Nothing switches on automatically. If the forward record lands below
break-even, the collector is removed and RSI remains the only trigger,
on evidence.
