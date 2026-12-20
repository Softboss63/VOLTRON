# Binary fundamentals: Fear & Greed, trade news, volatility (2026-12-20)

Franklin asked Voltron to perform fundamental analysis — check trade news,
use it to understand volatility, and watch the Fear & Greed Index. The
layer is live as **context plus a shadow A/B**, because the backtest below
did not earn any of it a gate on signals. That distinction is the point of
this document.

## Sources (free, keyless)

- **Crypto Fear & Greed Index**, alternative.me public API: current value,
  yesterday, 7/30-day averages, 7-day change, trend, 30-day history.
- **Trade news RSS**: CoinDesk, Cointelegraph, Decrypt, The Block, and the
  Federal Reserve's press releases. Headlines are deduplicated across
  outlets (earliest wins), tagged by asset (BTC/ETH/SOL/XRP/macro), and
  classified by transparent keyword rules — hack, liquidation, Fed/macro,
  ETF, regulation, exchange, listing, stablecoin, upgrade, flows,
  price-move — with impact (opinion pieces can't be high impact) and a
  bullish/bearish lexicon. Impact decays with age (half-life 2h high, 1h
  otherwise), so yesterday's hack isn't today's market.

Quiet minutes refresh a 10-minute database cache, failures included in the
cadence; boundary cycles only read the cached row, because a slow headline
must never cost the 15-second emission window. A failed refresh keeps the
last good payload with its age.

## Volatility state

Per asset and for the market: **calm / elevated / event-driven**, from three
stored inputs — realized volatility (ATR14/ATR60), news intensity
(headlines/hour, high-impact events in 2h), and extreme Fear & Greed. The
inputs ride beside the label on every signal, so better thresholds can be
re-derived later instead of trusting these forever.

## The backtest (120 days, all 7,226 signals, exact shipped rule)

Validation reproduced the tiers exactly (T1 57.6% n=2,116, T2 54.8%
n=2,000, T3 54.4% n=3,110). Fear & Greed joined without lookahead, with a
prior-day sensitivity that changed nothing. Sixty tests, day-clustered
intervals, Bonferroni at p<0.0008.

| Condition | Result | Read |
|---|---|---|
| F&G extreme fear vs greed | 55.7% vs 55.9%, p=0.93 | Flat |
| With vs against sentiment | −1.0 train, +5.5 holdout | Flips sign; PUTs beat CALLs in every band — drift, not sentiment |
| volRatio 2–3 | 51.5% train, 64.1% holdout | Textbook flip |
| Realized vol / ATR percentiles | p=0.36 | Noise |
| F&G 7-day change ≥ +10 | 61.0% vs 54.9% | Best flag, but 12 days / 3 episodes |
| volRatio >1.5, Tiers 1+2 | +4.1 pooled | Consistent, but Tier 3 reverses |

Coverage is the deeper problem: train sentiment ran 50–78 (median 69),
holdout 5–68 (median 12). The periods barely overlap, so pooled
fear-versus-greed is mostly a period comparison. And frequency kills the
tempting gates — dropping against-sentiment signals takes 61.3→33.2/day
for +0.7 points; dropping extreme fear makes holdout *worse*.

News itself has **no honest free historical backtest** (RSS doesn't archive
with reliable timestamps), so its record starts now, plainly.

## What ships instead

- Fundamental panel: Fear & Greed gauge, market and per-asset volatility
  state, high-impact warning, top headlines with time/source/tags.
- Every signal stores its fundamentals, volatility state, F&G value/band,
  news intensity, and two **pre-registered shadow flags**: Flag A, F&G
  7-day change ≥ +10; Flag B, volRatio > 1.5 in Tiers 1–2. Fixed test:
  fresh data must still beat the tier baseline with a clustered interval
  excluding zero, or the flag gets deleted rather than re-tuned.
- Signal cards and Telegram carry one compact context line, including a
  high-impact news warning when one exists.
- `/api/binary/stats` tallies settled signals by volatility state, F&G
  band, news intensity, and both flags.

A flat result means no large effect in a sample with essentially one regime
change — not proof none exists. A two-point conditioning effect would also
sit inside the unknown spot-versus-OTC gap, still the bigger open question.

## Incident: boundary signals lost on deploy day (2026-12-20)

The signal INSERT gained seven fundamentals columns and seven parameters
but only six placeholders, so MySQL rejected every boundary signal with
`ER_WRONG_VALUE_COUNT_ON_ROW` while quiet minutes (no signal, no insert)
succeeded — the 11:15 and 11:20 WAT boundaries that fired a signal stored
and sent nothing. The test fake pool now counts INSERT columns, values,
placeholders and args like the real server, so this class of mismatch
fails tests instead of production.
