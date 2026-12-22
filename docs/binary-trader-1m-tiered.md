# Binary Expert Trader — 1-minute tiers, regime labels, and the switch

2026-12-19. Franklin asked for a regime-switching trader — trend-pullback
continuation in a trend, swings in a range, signals every minute — plus an
on/off button. The button ships exactly as asked. The strategies don't,
because 120 days of Coinbase 1-minute candles (BTC/ETH/SOL/XRP, 60 days
train and a 60-day holdout, frozen rule list before holdout ran) rejected
them on large samples. What ships instead is the most frequent system the
data actually supports, with the regime classifier kept as a label and
every tier carrying its measured rate.

## What was rejected, and by how much

Break-even at an 80% payout is 55.6%. Against that line:

- **Trend pullbacks** don't resume on this timescale. The least bad
  variant, entering into a counter-move of at least 1 ATR, won 50.3% in
  train and 49.9% in holdout on about 50 signals a day. Pullbacks to EMA21
  with a confirming candle went 50.2% / 48.3%, and confirmation
  consistently hurt, because a confirming candle means the bounce already
  happened. Going *with* an extension in a trend was the worst rule in the
  study at 45.5% in holdout.
- **Range swinging** is noise with a good story. Fading RSI extremes inside
  a classified range went 49.7% / 54.1% — a swing that large between
  periods is the signature of a rule without a stable edge — and fading the
  range edge itself won 50.3% / 51.8% on over 230 signals a day.
- **Combining them rescues neither.** The requested system won 50.0% /
  52.1% at about 93 signals a day, 48.9% in holdout at boundaries, and a
  loose version produced 592 signals a day at about 51%. Adding the
  pullback signals to the working fade dragged 57.5% down to 54.3% in
  holdout, so they aren't neutral filler for a frequent feed; they're
  actively dilutive.

Every classifier tested (ADX, EMA separation and slope, higher-high
structure, efficiency ratio, and the combined one below) describes the
past and none predicts the next minute: each one's "trend" reverts, with
1-minute continuation at 48.2–49.2%. On 1-minute crypto candles a strong
recent move is mostly finished by the time any of these measures can see
it.

## What ships

**The regime label.** The combined ER+EMA classifier, exactly as frozen in
the backtest, now rides on every asset and every signal:

- *Trend up/down* — the 60-minute efficiency ratio (|net move| ÷ total
  path) is at least 0.25, with EMA21 separated from EMA50 by at least
  0.3·ATR60 in the same direction. Only about 10% of minutes qualify.
- *Swing / range* — efficiency at most 0.15 with the EMAs within 0.5·ATR60.
- *Transitional* — everything else, with the 60-minute lean shown.

It's context, never a filter, because gating the fade on regime didn't
improve holdout. About 74% of the fade rule's signals fire while the market
classifies as trending, and the trade goes against that trend — most
signals fade a trend extension at the candle close.

**Tiered 1-minute fade at 5-minute boundaries.** Timing to the boundary
matters more than any indicator tested. The fade rule won 57.8% / 57.5%
when it fired exactly at a 5-minute boundary with 1-minute expiry, while
the identical rule evaluated every minute dilutes to 53.3% / 55.2%, below
break-even. Automated flow keys off 5-minute closes, extremes at the close
get pushed slightly too far, and the first minute of the new candle snaps
back. So frequency comes from loosening RSI at boundaries, in tiers:

| Tier | RSI(14) | Added signals measured | Displayed | Cumulative/day | After cap |
|---|---|---|---|---:|---:|
| 1 Strong | ≤25 / ≥75 | 57.6% (n=2,116, CI 55.1–60.1%) | 57% | ~18 | ~14 |
| 2 Standard | 26–30 / 70–74 | 54.8% (n=2,000, CI 51.8–57.7%) | 54% | ~35 | ~27 |
| 3 Frequent | 31–35 / 65–69 | 54.4% (n=3,110, CI 52.3–56.5%) | 54% | ~61 | ~46 |

All tiers still require ATR(14)/ATR(60) > 1.2, the 180 closed-candle
window, and the exact boundary candle. Nothing beyond RSI 35/65 signals —
the 36–40 band measured 52.6%. At most two signals per window, best tier
first and then by |RSI−50|, because four correlated assets in one move is
one trade taken four times. No cooldown; it tested worse.

The tier rows show what each loosening *adds*, because that's the decision
being made. Tiers 2 and 3 both sit below 55.6% break-even at an 80%
payout, and the switch card, the tier cards, the signal card and the
Telegram message all say so. They'd need roughly 85%+ payout (break-even
54.1%) or the 2-minute expiry — 2 minutes beat 1 for every tier (58.5 /
57.9 / 55.2%), so if the platform offers it at a similar payout, that's the
better trade. Frequency also clusters: Tiers 1+2 produced a signal in only
38% of hours, Tiers 1–3 in 53%. Tier 1 flat-staked finished +78 units over
120 days with a 35-unit drawdown and a 12-trade losing streak, and its
interval includes break-even, which is the honest state of knowledge after
2,116 trades.

## The switch, and what "off" guarantees

`binary_trader_settings` holds one row per account, foreign-keyed to
`auth_users`, with `enabled` defaulting FALSE in the schema as well as in
the read model. No code path turns anyone on — not a migration, not a page
poll (reading the default doesn't even create a row), not this deployment.

- **Off (default):** no Telegram, ever. The engine still shadow-logs every
  signal it would have sent, flagged `shadow=1` and labelled in history,
  because forward evidence is the only way to learn whether spot rates
  survive an OTC quote. A signal is shadow whenever nobody was eligible to
  receive that tier.
- **On:** Tier 1 and Tier 2 go to that account's linked Telegram chat at
  emission. Tier 3 also goes, while the separate Frequent toggle stays on.
  Frequent defaults on, since Franklin asked for frequency and the toggle
  shows its below-break-even rate in plain sight; it means nothing until
  the main switch is on.
- One query decides recipients — trader on, chat linked, Frequent still on
  for Tier 3 — and retries re-run it, so turning the trader off stops
  retries too. The tests drive every combination, including a Telegram
  stub that throws if it's touched while off.
- No trade is placed for anyone in any state. Pocket Option and Binomo
  have no official API, and signals are where this stops.

Authenticated endpoints: `GET /api/binary/signals` carries the account's
settings, and `PUT`/`POST /api/binary/settings` saves `{enabled,
frequentTier}` (either or both; the account always comes from the session).

## The minute cycle

`GET /api/binary/cycle` should be called **every minute**. Each minute
claims itself exactly once, however often anyone calls:

1. A ping up to 53s before a 5-minute boundary claims that boundary and
   waits for it (longest wait 55s, inside the function budget). A ping up
   to 15s after the boundary still serves it. Those windows span 68
   seconds on purpose: a scheduler firing every 60s can't slip between
   them, whatever phase its clock sits at, and when two pings reach the
   same boundary the claim makes them one cycle.
2. A ping later than the 15s cutoff skips that boundary entirely. The
   cutoff is prudence rather than measurement — 1-minute OHLC can't measure
   a ten-second delay — but acting a full minute late drops Tier 1 from
   57.6% to 53.9%, so the line belongs close to the boundary. A boundary
   candle that only becomes readable after the cutoff is skipped the same
   way.
3. Every minute, boundary or not, settles what's due against the exact
   candle that closes at expiry (60 seconds after entry; a missing candle
   stays pending for the next minute) and refreshes the regime snapshot
   the page shows. Mid-minute reasons name the next signal boundary.
4. A failed Telegram drop gets one immediate second attempt inside the
   same 15s cutoff and never a cross-minute one. By the next cycle a
   1-minute signal is history.

The cycle response carries the minute kind, regimes per asset, stored
signals with tier and shadow flags, settlement count, waiting reasons and
the enabled-user count — counts and market data only, no user data.
Signals store setup (`fade-1m-t1/t2/t3`), tier, regime and direction,
calibrated probability, RSI, volatility ratio, entry delay and shadow.
Live stats judge the 1-minute tiers only; the previous 5-minute fade keeps
its rows and a separate tally, because blending a 59% 5-minute rule into a
1-minute record would flatter exactly the number that needs to stay raw.
Run summaries and claims older than two weeks are pruned by the hourly
cycle; signals never are.

## The OTC warning, which got worse at 1 minute

Coinbase spot isn't the venue, and a 1-minute trade is more exposed to that
gap than a 5-minute one because the moves are smaller. A 0.1 ATR quote
haircut takes Tier 1 from 57.6% to 54.8%, 0.2 ATR to 50.8%; the median
favourable move is only 0.20 ATR. A generated OTC quote also may not have
the 5-minute-boundary snapback at all, since its price isn't traded flow.
That's the biggest unknown here. Nobody should stake real money on these
numbers until the shadow log has been compared with the platform's own
quotes for a few hundred trades — which is precisely what leaving the
switch off for a while buys.

## Assumptions worth naming

- The 80% payout is assumed, not read from a platform. It's the line that
  decides whether Tiers 2 and 3 are marginal or viable, so the real payout
  on the account matters more than any further backtesting.
- The scheduler is assumed to ping every minute. The cycle tolerates any
  phase and a missed minute, but a 5-minute cadence would leave regimes
  stale and settlements late, even though boundaries would mostly still be
  served.
- The holdout wasn't pristine for the pre-existing fade rule, and two
  adjacent 60-day periods are one market in one year. The tier ladder,
  regime variants and timing comparisons were new.
- Forex stays out: Yahoo's EUR/GBP/AUD candles are degenerate, and nothing
  here changes that.

## 15-second and 30-second confirmation (2026-12-19)

The engine already measured RSI, ATR and regime on closed **1-minute
Coinbase candles** (`granularity=60`). It now also builds real 15s and
30s candles from Coinbase public trades for the exact windows into a
signal boundary — trade counts included, trades at or after the boundary
excluded, nothing interpolated from the 1-minute candle. Mid-minute
cycles refresh the readings at the last completed 15s mark. A trades
failure or six-second timeout reads as no data and never blocks a signal
the backtested rule earned.

Confirmation was frozen before outcomes were examined: a candle aligns
when it's green for a CALL or red for a PUT; both aligned is confirmed,
one is partial, neither is unconfirmed. The full study covered all 7,356
tier signals over 120 days, using Binance aggregate trades for historical
sub-minute colour against Coinbase signal/settlement (a real
cross-exchange caveat, since the median 15s move was only 2.5bps).
Confirmed signals won 58.6% (n=1,785) against 55.5% ungated, 53.3%
partial and 55.0% unconfirmed; the clustered confirmed-versus-rest gap
was +4.2 points (95% CI +0.8 to +7.6). That still doesn't justify a hard
gate: confirmed Tier 1 (61.8%, n=422) wasn't significant on its own, and
gating Tier 1 would cut it from 17.9 to 3.6 signals a day while discarding
unconfirmed signals that won 56.3%, above break-even.

So confirmation ships as shadow A/B. Every signal stores its sub-minute
candles and state, Telegram and the page show it, and the page tallies
settled win rates by state. A promising post-hoc hypothesis — Tier 1
ungated plus confirmed Tiers 2–3, 57.6% at 29.4/day — stays a hypothesis
until forward data tests it. Full study:
`~/workspace/voltron-trader-rebuild/subminute-confirmation.md`.

## Tier colour indicators (2026-12-19)

All tiers come in while the main switch is on, with Frequent still
separately toggleable. Strong has a deep green fill, Standard a light
green-yellow fill, and Frequent a yellow fill. Signal cards, tier cards,
last-10 chips, history, and Telegram carry the same indicator plus the
tier name and exact measured confidence (57.6%, 54.8%, 54.4%), so colour
is never the only cue and Standard/Frequent don't collapse into one rounded
54%. Sub-minute confirmation remains shadow A/B and doesn't adjust
confidence until forward data supports an adjustment.

## Trend-market technique (2026-12-22)

Franklin: fade-only bleeds in a confirmed trend; use a different technique
for that market, inside the 1-minute horizon (no 15-minute structure for
1-minute trades — late structure, late entry). Tested at 5-minute
boundaries on 120 days of Coinbase 1-minute candles, train/holdout, plus a
fresh 2026-12-18..22 check. Trend continuation all rejected: pullback to
EMA21 resumption 40.1%/53.3%, impulse continuation 39.5%/45.9% (24.0%
fresh), prior-5-minute breakout 31.1% fresh, prior-boundary-candle break
39.2% fresh, RSI midline reset 41.1%/51.4%. Median move already spent at
entry for continuation triggers was 0.7–2.3 ATR — Franklin's late-entry
point, measured. Suppressing counter-trend fades also rejected: they are
the best cell in every tier (Strong 57.7% n=1,564; Standard 56.9%
n=1,014; Frequent 56.1% n=1,135, vs 57.2/52.6/53.5% outside a trend), so
labels are now regime-conditioned per cell.

Shipped second technique: Bollinger trend-extension snapback. Confirmed
trend, boundary close ≥2σ from the 20-minute mean in the trend direction,
faded 1 minute, only when no RSI tier fires. Incremental population:
61.2% train (n=672), 56.0% holdout (n=561), 58.8% pooled (n=1,233),
~10/day uncapped, 65.1% (n=43) fresh. Latency honesty: median 3.14 ATR of
move already spent at entry — that extension is the setup, not chasing;
the expiry minute's median favourable move was +0.126 ATR in holdout.
Replay of 2026-12-22 00:00–06:45 WAT: old tiers 11–15 uncapped, the new
technique would have added 0–4. It would not have saved that morning.
