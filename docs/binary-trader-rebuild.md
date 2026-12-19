# Binary Expert Trader — the 2026-12-19 rebuild

> Superseded the same day by the 1-minute tiered trader in
> `docs/binary-trader-1m-tiered.md`. This document stays as the record of
> why the confluence engine went and where the fade rule came from; the
> 5-minute fade it describes keeps its history rows, excluded from the
> 1-minute live stats.

The trader now runs one backtested setup instead of a confluence scorer.
This document records why, the exact rule, and what the numbers can and
can't promise.

## Why the old engine went

Replaying the unmodified production `analyze()` at 5-minute boundaries
over 120 days of Coinbase candles gave **46.1% over 8,464 decisive
signals** — worse than always pressing PUT (50.7%). The gates only fired
after a move was over (median Bollinger z 1.98 and RSI 68 in the trade
direction), because EMA, MACD, RSI, momentum and patterns were the same
past move counted several times. Its "confidence" was a vote count: the
85–90% band won 47.7%. The last-10 adaptive gate made survivors slightly
worse (46.0%), since demanding more of a score that predicts nothing can
only cut volume. Timing compounded it: entries were 60–175s stale,
expiries weren't aligned to boundaries, settlement used a covering or
latest candle (sometimes hours late, sometimes Friday's close on a
Saturday), and page polls ran unthrottled cycles that wrote signals.
EUR/USD, GBP/USD and AUD/USD could never signal at all, because Yahoo
returns degenerate candles for them (open = high = low = close).

## The rule, exactly as backtested

At a 5-minute boundary, on the last 180 closed 1-minute Coinbase candles:

- RSI(14), Wilder-smoothed and rounded as the backtest read it, at or
  below 25 → CALL; at or above 75 → PUT.
- Only while volatility is expanding: ATR(14)/ATR(60) > 1.2, with ATR as
  the simple mean of true ranges and the ratio rounded to 3 decimals.
- At most the two most extreme assets per window (by |RSI−50|). Four
  crypto assets often go extreme in one move; taking everything produced
  16 losses in a row in the backtest.

Measured rates on Coinbase spot: 59.2% in a 60-day holdout nobody had
seen when the rule was chosen (n=1,110), 59.3% in the main 60 days
(n=1,019), and **59.6% capped at two per window** (994W-675L, 15 draws,
about 14 signals a day). The page and Telegram show 59%, rounded down,
because the volatility condition involved one selection step and a
forward test will probably land a point or two lower. No secondary setup
earned a place: support/resistance, patterns at levels, trend pullbacks
and range fading all sat at 49–53% or flipped between periods.

Expectancy replaces the old 70% floor. Break-even at an 80% payout is
55.6%, so 59% measured is about +0.06 units per unit staked on spot.

## The honest 80/20 statement

**80% was not reachable at any useful frequency.** The strictest filter
combination in 120 days hit exactly 80.0% — on 15 trades, which is
noise. The leading real rule reached 80% on exactly one of 121 days, and
its rolling last-10 sat at or above 80% about 22% of the time and at or
below 40% about 23% of the time. A genuinely profitable process spends
plenty of time looking broken over ten trades, which is why the last-10
panel is display only now. High-50s on spot is what the data supports,
and selectivity (rejecting most windows) is how it gets there.

Whether ~59% on Coinbase spot survives Pocket Option/Binomo OTC quotes
is unknown. The median favourable move is only 0.28 ATR; a 0.2 ATR quote
haircut takes the backtest to roughly 52–54%. Forward logging measures
spot honestly, and it should be compared with platform results over a
few hundred trades before real money follows it.

## Timing, and why the cycle waits

Acting a full minute late drops the rule to about 54%, below break-even,
so timing is correctness here.

- The scheduler pings around :x4/:x9, roughly 50 seconds before a
  boundary. The cycle claims that boundary and waits for it, then
  fetches candles with an explicit start/end range. Coinbase's default
  candles response can't be trusted: probed on 2026-12-19 it alternated
  between a fresh candle and one minutes old with a provisional close,
  while an explicit range already had the final closed candle.
- A lagging asset gets retries every few seconds, but nothing is emitted
  more than 60 seconds into a window. A mid-window ping settles what's
  due and signals nothing.
- Entry is the close of the candle that closes at the boundary; expiry is
  exactly five minutes later. Settlement reads only the candle that
  closes at expiry — if it's missing, the trade stays pending rather
  than being graded against a neighbour. Exit is rounded to the stored
  DECIMAL(24,8) precision first, so identical prices are draws.
- Stale, gappy (180 candles spanning over 190 minutes), degenerate or
  still-forming series are NO TRADE with the reason shown. Closed markets
  can't signal, and forex is out entirely until a real feed and a real
  test exist: five days of Yahoo USD/JPY and COMEX gold proved nothing.

## What gets recorded

Every signal stores its setup, calibrated probability, RSI, volatility
ratio, boundary entry, expiry and how many seconds into the window it
went out. The page shows the live record overall, by asset and by
direction, next to the backtest numbers. Legacy rows keep `setup NULL`,
so their history stays in the database without contaminating any number
on the page. Page polls only read; the deduped cycle is the only writer,
and its claim key is the target boundary, so an early ping and a late
ping for the same boundary are one cycle.

## Assumptions worth naming

- The 80% payout is assumed, not read from a platform. Lower payouts
  raise break-even (58.8% at 70%), which would erase this edge, so
  signals shouldn't be taken at materially lower payouts.
- Coinbase spot stands in for the traded price. That's the largest gap
  in the whole exercise, and only forward comparison can close it.
- The existing 5-minute scheduler is assumed to keep pinging near
  boundaries. The cycle tolerates pings from 2.5 minutes early to 60
  seconds late; outside that it settles and waits for the next boundary.
