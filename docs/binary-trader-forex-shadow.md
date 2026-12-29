# Forex shadow engine (2026-12-21)

Franklin expects forex beside crypto, and the backtest said the crypto rule
mostly doesn't transfer. This is the professional middle: a separate forex
engine that has to earn promotion with forward evidence, instead of crypto
labels pasted onto forex pairs.

## The evidence, including the correction

The engine shipped on a backtest of August to mid-November 2026: pooled
Strong 54.8%, with GBP/USD at 57.6% (n=250) and USD/JPY at 56.3% (n=355),
both holding above break-even in that window's holdout. Later the same day,
a pre-registered test of eight additional setups extended the sample to
January–13 November 2026 — about 323,000 1-minute candles a pair, 226
trading days, rollover excluded, and the original numbers reproduced
exactly on the original window before anything new was trusted. The
August–November window had caught the rule in its best stretch of the year
(August alone ran 62.0%):

| GBP+JPY Strong, 5-minute boundaries | Win rate | n | Units | Per trading day |
|---|---|---|---|---|
| January–10 July | 50.5% | 839 | −75.8 | 6.4 |
| Recent holdout (10 July–13 Nov) | 57.3% | 627 | +19.2 | 7.2 |
| Full sample | 53.4% | 1,466 | −56.6 | 6.7 |

By pair, full sample: **GBP/USD 52.0%** (n=686, January–July 48.8%,
holdout 57.5%, about 3.2 a trading day) and **USD/JPY 54.6%** (n=780,
52.3%, 57.1%, about 3.5). Both sit below the 55.6% break-even at 80%
payout, so those are the headline labels now, marked below break-even. The
recent holdout is the only reason the rule is still being measured, and the
forward shadow record decides — the backtest no longer argues for it on
its own.

None of the eight new setups earned a slot either. All ten pre-registered
primary cells failed holdout, most with four-figure samples: trend
pullbacks, Asian range fades, Bollinger fades, prior-hour sweeps and
breakouts, momentum bursts, EMA-distance fades, liquid-hour EUR/AUD, and
every-minute Strong (50.8% in holdout, and it would need a paid feed
besides). EUR/USD and AUD/USD sit at 50.9% each on the extended sample;
gold lost on the original window and wasn't retested. (Standard and
Frequent tiers shipped later, on 2026-12-22 — see the tiered section at
the end.) Frequency for its own sake was easy —
some of those setups print over a hundred signals a day — they just lose.
One descriptive cell (Bollinger fade in the overlap) and one losing cell
(GBP/USD after 17:00 UTC, 36.0% over n=100) earned forward shadow flags in
the report, but those are a separate decision and aren't in this engine.

## How the engine behaves

- **Three tiers, built like crypto** (since 2026-12-22; Strong only before
  that): Strong RSI ≤25/≥75, Standard 26–30/70–74, Frequent 31–35/65–69
  at 5-minute boundaries, the shipped ATR(14)/ATR(60) > 1.2 gate and
  candle hygiene. Each pair-and-tier carries its own measured label and
  sample size everywhere it appears, below-break-even tiers labelled
  plainly rather than withheld.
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
from the rate) whose forward win rate **clears the 55.6% break-even**. On
the full-sample numbers that bar may well never be reached, and the page
says so — that's the measurement working, not a delay. The page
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

The poll originally ran once, 35 seconds past the boundary (superseded 2026-12-22 — see the feed fix below). Production's first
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

## Making the running engine visible (2026-12-21)

Franklin asked to get the forex predictions running. They were running —
production showed both pairs checked at the boundary, RSI 44 and 61, no
trade — but Strong fires about 6.7 times on a trading day across both
pairs, so a page built around signals looked dead for hours. The checks
themselves now carry the page, with no change to any trading rule:

- **A verdict per pair, first on the card.** "14:00 WAT verdict — No trade,
  RSI 45, needs ≤25 or ≥75", with the server's full reason underneath. A
  stretched RSI that failed the volatility gate says so in the headline,
  and a feed skip reads as "No reading", never dressed up as a no-trade.
- **The gates it was judged against.** A Strong-only RSI gauge (crypto's
  three-tier gauge would promise tiers forex doesn't have), the distance
  to each trigger, and the ATR gate as pass/fail against 1.2. Thresholds
  arrive from the server (`gates`, sourced from `binary-analysis.js`), so
  the JSX doesn't hold a second copy of the rule. Readings are always
  labelled with the close they came from — there is no live RSI between
  boundaries, and the credit budget forbids one.
- **The last twelve boundary checks.** A ring buffer in the existing state
  JSON keeps an hour of verdicts, one entry per boundary, seeded from the
  summary that was already in production. No new table, and a test counts
  the polls to prove it costs zero extra Twelve Data credits.
- **A countdown that admits the poll delay** (+35s then, +50s with a bounded +80s retry since 2026-12-22). It counts to when the next
  verdict is expected, says "checking" during the gap, names which
  boundary the cards still show, and says plainly when a window was missed
  instead of leaving an old verdict posing as new.
- **Stale readings keep their data.** The read model used to blank
  everything past 15 minutes; a missed scheduler stretch or a weekend now
  shows the last real readings with their age and the reason they're old.
  An expired shadow signal says expired, too — nothing poses as live.

Expected frequency sits above the cards (6.7 signals a trading day from
the measured constants, out of 288 boundaries), so a quiet hour reads as
the engine working as measured.
Crypto's switch, tiers, Telegram and cycle timing weren't touched, and
forex stays shadow. The setups backtest answered whether frequency could honestly rise: it
can't, yet — this change adds no setups, and the two forward flags the
report proposed are a separate decision.

## Feed fix and session intelligence (2026-12-22)

Franklin uploaded two trading books and ordered the engine to learn from
them and to identify active trade sessions — then corrected the shape:
sessions are internal engine intelligence only, never displayed, to handle
trades smarter and produce more forex predictions. Three findings came out
of that work, and this change implements all three.

### The books don't ship

Fourteen pre-registered candlestick/chart-pattern families from the two
books (engulfing, pin rejection and continuation, doji and dragonfly/
gravestone doji, morning/evening star, harami, tweezers, inside-bar
continuation/breakout/false-breakout, range breakout and false-breakout
fade, compression breakout) were tested at 1-minute expiry on the
January–November sample, pooled across four majors, holdout samples of
3,264–27,107 trades. **All fourteen reject.** The best family, doji
reversal, won 51.5% in holdout against the 55.6% break-even; most sit
below 50%. Both books warn against exactly this timeframe (daily/4H
patterns with stops and targets are a different product), so no book
setup ships or shadows. A relaxed-ATR frequency variant in liquid hours
was also rejected: it bought 9.1 predictions a day by diluting quality
(the incremental signals won 52.5% full sample).

### Why boundaries were dropping, and the fix

Two root causes, both measured:

1. **Twelve Data's latency has a tail.** Demo-symbol measurement on
   2026-12-22: the closed boundary candle first appeared 16.8–39.8
   seconds after the minute ended, and 1 in 9 checks was still
   unpublished past the old +35s poll. Poll logic and timestamps were
   correct; the single poll was simply too early for the tail, and the
   boundary was dropped with an honest "hasn't been published" verdict.
2. **Late scheduler pings silenced forex.** A ping 16–60s after a
   boundary is a missed boundary for crypto (correctly — a stale crypto
   signal isn't the backtested trade), and forex inherited that cutoff,
   so it never ran at all and said nothing.

The fix: first poll at **boundary+50s**; one bounded retry at **+80s**
only for a pair whose boundary candle is still unpublished (fetch errors
and timeouts are not retried — they may be a rate limit), labelled
`attempts`/`latePoll` in the verdict. The retry budget is a hard cap of
**160 retry credits per UTC day**, persisted in the feed-health counters
so a restart can't reset it. Credit math: boundary polling is
2 pairs × 288 boundaries = 576 credits on a full trading day;
576 + 160 = **736 < 800** free-tier credits, weekends still cost nothing.
Missed-boundary pings now still check forex for that boundary (polling
immediately if the +50s mark has passed, retry rule unchanged), deduped
against the stored summary so no boundary can double-run or double-charge.
Crypto's path, timing, switch and Telegram are untouched; forex still
runs after crypto.

Feed health persists in the state summary JSON, reset each UTC day:
boundaries checked, pair checks, unpublished at first poll, retried,
recovered, timeouts, errors, last missed candle. The page shows one
compact line of it — the engine showing its work, not a session display.
Every boundary verdict now carries attempts, poll delay and the latest
candle close, so a feed-decided boundary is distinguishable from a
rule-decided no-trade.

### Sessions, internal only

`server/forex-sessions.js` computes active sessions DST-correctly via
Intl from local market hours — Sydney 08–17 Australia/Sydney, Tokyo 09–18
Asia/Tokyo, London 08–17 Europe/London, New York 08–17 America/New_York —
returning active sessions, primary (London/New York overlap when both are
active, else most recently opened), overlaps, minutes since open and
open events. Weekend close and the 22:00–24:00 UTC rollover are unchanged.
Signals and verdicts are tagged with the primary session and all active
sessions (`setup`, `sessions`, `session_tier` columns added by an
idempotent information_schema migration; unique key is now
`(asset, window_start, setup)`). There is no session banner, widget or
showcase; the only visible trace is a small tier tag on a signal card.

Session decisions, from the session backtest (fixed-UTC windows on the
same January–November sample):

- **Prime tier** when a Strong signal is home-matched (GBP/USD while
  London is active; USD/JPY while Tokyo is active) or the London/New York
  overlap is active. Closest measured cells: home-matched pooled 55.9%
  full sample (n=537, holdout 58.0%), London+overlap 56.5% (n=504,
  holdout 57.8%, about 2.3–2.4 a trading day). The live definition is
  DST-correct local hours, not the exact fixed-UTC cells measured, so the
  label says "closest measured cells … nearest evidence, not an exact
  label" and the pair's own full-sample rate stays the headline.
- **GBP/USD New York suppression:** Strong GBP/USD while New York is
  active and London is not won 35.2% full sample (n=88), bad in both
  halves (33.3% train, 39.3% holdout) — the worst cell in the exercise.
  Those candidates are suppressed: the verdict explains why, and the
  signal is not stored or counted. Suppressing only that cell keeps about
  **6.3 counted predictions per trading day** (from 6.7 unrestricted) at
  54.6% full / 58.1% holdout in backtest terms. All other Strong signals
  are standard tier with the pair label.
- Forward records split by primary session and by tier in the read model
  (pre-tier rows keep their own bucket). The promotion bar is unchanged:
  200 settled counted signals above the 55.6% break-even, then Franklin's
  decision.

Caveats, plainly: the session hypotheses partly recycle the same sample
that flagged London/overlap as better hours and GBP/New York as poor, the
backtest windows were fixed-UTC and DST-smeared, and the train/holdout
regime shift flatters every Strong cell after July. Tiering and
suppression are shadow arguments, not proof of a live edge — the forward
record, split by tier, decides. Expected output is about 6.3 counted
predictions per trading day plus a verdict every boundary, and realized
frequency should rise toward that number now that boundaries stop
dropping to the feed tail and late pings.

## Cycle response contract (2026-12-22 timeout fix)

The forex check never holds the `/api/binary/cycle` response open. An
early scheduler ping arrives up to 53s before a boundary and waits for
it; forex then sleeps until boundary+50s (one retry at +80s) for Twelve
Data to publish. Awaited inline, that made every pre-boundary ping a
100s+ hang and the scheduler timed out at 90s with zero bytes (03:39,
03:44, 03:49 WAT on 2026-12-22 — three for three; boundaries themselves
ran and stored signals). On Vercel the forex check now runs as
background work (`waitUntil`) after the response, which returns once
crypto has stored and sent everything it owes; the verdict lands in the
forex tables when the poll completes. The cycle response reports
`forex.state: "deferred"` for that boundary. Locally and in tests,
without a background runner, the check is awaited as before.

## Dropped-verdict recovery (2026-12-22, later that morning)

Background execution is a fast response, not a guarantee: the 05:30 UTC
boundary verdict never landed (05:25 and 05:35 did, no error logged),
and feed health counted only checks that ran, so the hole was invisible
in the counters — 35 checked where 36 boundaries had passed since the
session engine deployed. Three defences now:

- A mid-minute cycle whose latest boundary is past its poll+retry window
  (+150s) asks forex for that boundary again. A boundary already in the
  verdict history dedupes with zero upstream calls, so quiet minutes cost
  a database read; only a genuinely missing verdict spends credits
  (2 per recovery, capped at 20 recovered boundaries a UTC day:
  576 boundary + 160 retry + 40 recovery = 776 < 800 free credits).
- A normal boundary run gap-fills boundaries missing since the previous
  verdict from the same fetched series — the 180-candle series contains
  them, so gap-fill costs no extra credits (at most 6 boundaries).
- The state summary is re-read before writing and merged from the
  freshest copy, so a concurrent boundary's verdict can't be overwritten
  out of history, and a late recovery never regresses a newer headline.

Recovered verdicts and signals are labelled recovered, with the reason
stating nobody could have taken them live; entry remains the boundary
close, exactly as backtested. Feed health counts `missedBoundaries` and
`recoveredBoundaries` alongside checks, and the page shows them.


## Tiered forex (2026-12-22, Franklin's correction)

"Six trades is too small. See how we worked on the crypto signals."
Forex now ships the crypto philosophy: frequent tiered signals,
colour-coded (deep green Strong, light green-yellow Standard, yellow
Frequent), measured confidence on every tier, below-break-even tiers
labelled plainly rather than withheld, each tier tracked separately
forward, promotion per tier (200 settled above break-even, then
Franklin decides), still shadow and out of Telegram.

Backtest: exact shipped rule, January–13 November 2026, 226 trading
days, DST-correct sessions, rollover excluded, GBP/USD New York-only
suppression applied at every tier (that cell: Strong 36.4% n=107,
Standard 50.0% n=118, Frequent 44.5% n=146).

| Pair | Tier | Full | n | Train | Holdout | Per day |
|---|---|---|---|---|---|---|
| GBP/USD | Strong | 54.9% | 579 | 52.1% | 59.5% | 2.66 |
| GBP/USD | Standard | 51.7% | 632 | 51.9% | 51.5% | 2.93 |
| GBP/USD | Frequent | 54.4% | 975 | 54.6% | 54.0% | 4.51 |
| USD/JPY | Strong | 54.6% | 780 | 52.3% | 57.1% | 3.54 |
| USD/JPY | Standard | 51.6% | 864 | 52.7% | 50.1% | 3.93 |
| USD/JPY | Frequent | 51.3% | 1,280 | 52.4% | 49.8% | 5.89 |
| Pooled | Strong | 54.7% | 1,359 | 52.2% | 58.0% | 6.2 |
| Pooled | Standard | 51.7% | 1,496 | 52.4% | 50.7% | 6.9 |
| Pooled | Frequent | 52.6% | 2,255 | 53.4% | 51.6% | 10.4 |

Total about **23.5 counted predictions per trading day** (52.9% pooled).
Every tier is below the 55.6% break-even on the full sample and says so
on its card; Strong's holdout is the only cell above it. Session cells:
prime (home-matched or overlap) helped Strong only — GBP/USD prime
57.6% (n=264), USD/JPY prime 57.0% (n=526) — and did not help Standard
or Frequent, so prime stays a context tag, sessions stay internal, and
no tier borrows a session cell as its label.

Variants tested and rejected: relaxing the ATR gate to 1.0 in liquid
hours for Standard/Frequent (36.3/day at 52.2% vs 23.5/day at 52.9% —
frequency bought by dilution); no ATR gate at all in liquid hours
(about 51% pooled); every-minute evaluation (already rejected, and it
would need a paid feed). Credit budget unchanged: boundary polling
both pairs, 576 + capped retries < 800.

## Update 2026-12-29: Telegram delivery approved + EUR/GBP frequency

Franklin directed "more frequent forex predictions" and then explicitly
approved "Send forex predictions to Telegram now", knowing the forward
record was 45-45 (50%), below the 55.6% break-even. That overrides the
200-settled promotion bar above by his word; the bar is now measurement,
not a gate.

What shipped:

- **EUR/GBP in its home-market hours only** (same rule, no tuning):
  window cells Strong 57.8% (n=187, holdout 61.1%), Standard 57.2%
  (n=276), Frequent 56.2% (n=457), pooled 56.8% (n=920), about 4.3 more
  counted predictions a trading day — expected total about 27.8/day.
  Median 1-minute move only ~0.3 pips: worst OTC quote-flip risk of the
  three pairs. Credits: 576 + 108 window + 70 retry cap = 754 < 800.
- **Poll +35s, retry +50s** (was +50/+80). Delayed-entry measurement:
  entering ~60s late collapses to 50.5-52.5% pooled; ~30-40s roughly
  holds. **Send-age cap 45s**: older signals shadow-log with the reason,
  never sent stale. Recovered/gap/rollover verdicts never deliver.
- **Delivery behind Franklin's existing switch** (same recipients gate
  as crypto, Frequent toggle included). Short Telegram line: pair,
  direction, tier colour, RSI, measured rate, below-break-even warning
  and payout floor where it applies, enter-within-15s-or-skip. Sessions
  never displayed — session fields also stripped from the stats API.
- **Two-loss protection covers forex**: delivered forex losses count in
  the same chain; in protection only Strong delivers, trigger combos
  cool down, max one delivered per boundary across engines.
- **Gap-fill cap 6 -> 24**: on 2026-12-29, 25 boundaries were missed and
  only 21 recovered; the oldest holes were dropped forever by the cap.
- Delivered vs shadow-only records are counted separately in stats and
  on the page. Paper/shadow is not Franklin's account result.
