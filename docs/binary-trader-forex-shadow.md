# Forex shadow engine (2026-12-21)

Franklin expects forex beside crypto, and the backtest said the crypto rule
mostly doesn't transfer. This is the professional middle: a separate forex
engine that has to earn promotion with forward evidence, instead of crypto
labels pasted onto forex pairs.

## The evidence that set the scope

103 days of real 1-minute history, the exact shipped rule, no tuning.
Pooled Strong won 54.8% (holdout 52.6%) against a 55.6% break-even at 80%
payout; Standard 51.2%, Frequent 52.7%. Only two pairs held above
break-even in holdout, and only at Strong:

| Pair | Strong | n | Train | Holdout |
|---|---|---|---|---|
| GBP/USD | 57.6% | 250 | 59.0% | 55.7% |
| USD/JPY | 56.3% | 355 | 56.4% | 56.3% |

EUR/USD (52.3%, holdout 48.4%), AUD/USD (55.9%, holdout 52.1%) and gold
(50.6%) lose, so they aren't in the engine. Forex Standard and Frequent
tiers don't exist — USD/JPY Standard at 47.1% was the worst cell in the
test. Frequency has to be earned with new evidence.

## How the engine behaves

- **Strong only** (RSI ≤25/≥75 at 5-minute boundaries, the shipped
  ATR(14)/ATR(60) > 1.2 gate and candle hygiene). Each pair carries its
  own measured label and sample size everywhere it appears.
- **Shadow first.** Signals show on the trader page beside crypto, marked
  shadow, and never go to Telegram. Its tables are separate
  (`binary_forex_signals`, `binary_forex_state`), so forex can't pollute
  crypto's history, record or Telegram retry path by construction.
- **The market clock is real.** Closed Friday 22:00 UTC to Sunday 22:00
  UTC — no fetching, no stale signals, no Saturday confidence. The
  22:00–24:00 UTC rollover never counts: spread widening makes bid quotes
  jump in ways an OTC quote won't reproduce, so candidates log under a
  pre-registered flag, settle separately, and stay out of the record and
  the promotion count. Sessions (Asian, London, overlap, New York) log
  per signal.
- **Crypto is never delayed.** Forex runs after crypto has stored, sent
  and retried its boundary, with a 6-second feed timeout. A dead feed
  skips the forex window with the reason on the page.

## Promotion criteria, written down first

Forex becomes eligible for a promotion decision after at least **200
settled shadow signals** (both pairs, rollover excluded, draws excluded
from the rate) whose win rate **clears the 55.6% break-even**. The page
shows the progress bar and the forward record. Reaching the bar switches
nothing on by itself — Franklin decides, ideally after comparing the
shadow log with Pocket Option/Binomo's own quotes, because a typical
1-minute forex move is 0.8–1.3 pips and the OTC quote gap hasn't been
measured.

## The feed and the key

Twelve Data's free tier, boundary polling only: two pairs every five
minutes is 576 of 800 daily credits on a full trading day, weekends cost
nothing, and settlement needs no extra call because the next boundary's
series contains the exit candle. One licence caveat: the free tier is for
personal/internal use, so charging users would need the paid Grow plan or
a different licence.

The poll runs once, 35 seconds past the boundary. Production's first
boundaries on 2026-12-21 showed why: crypto finishes a few seconds after
the close, and Twelve Data only publishes the closed forex candle 20–30
seconds after the minute ends (measured against the live feed), so an
immediate poll honestly found no candle for either pair. Retrying would
break the daily credit budget, so the engine waits instead. A shadow
signal therefore lands about 35 seconds into its 60-second window, with
entry still the boundary close the backtest used. That measures the rule
exactly, but it isn't a comfortable live entry, and the page says so —
promotion needs a faster feed as well as the proven record.

Without `TWELVEDATA_API_KEY` the engine is dark but honest — zero upstream
calls, no cycle errors, and the page says it's awaiting the data feed. The
moment the variable lands in Vercel Production and a deployment picks it
up, the next 5-minute boundary starts the shadow log on its own. The key
travels in an Authorization header, never in a URL, and its value lives
only in Vercel.
