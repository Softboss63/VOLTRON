# Binary forex multi technique rebuild

Franklin order on 2026-12-31: forex only, crypto updates off, RSI
feature only, confirmation zones and dominant direction, market
imperfection similarity with tolerance, candlestick and shape reading
on 1 minute candles, settlement expiry 5 minutes, every minute
evaluation design.

Implemented in this branch: crypto off at source with historical data
preserved, forex only adaptation and daily reporting, confirmation
zone shadow reading, technique switch shadow replay after two
delivered losses, forex page and Telegram wording for 1 minute
reading and 5 minute expiry.

Evidence gate: confirmation, book patterns and multi technique model
did not earn live promotion in walk forward tests. They remain shadow
until at least 200 settled forward trades per lane, measured rate and
units beat the live rule, chain and frequency are acceptable, latency
and broker quote are checked, and Franklin decides.

Feed blocker: every minute live polling exceeds Twelve Data free
quota. Boundary evaluation remains live until a legitimate feed route
is approved and verified.

## One market decision, 2026-12-31

Franklin said pick one market. Muse picked GBP/USD only for live
execution and headline reporting. Rationale: strongest movement and
liquidity, clear London and overlap behaviour, better payout
practicality than EUR/GBP tiny moves, more frequency than EUR/GBP,
and cleaner chart reading than USD/JPY intervention and carry driven
jumps.

EUR/GBP remains a shadow specialist because measured cells are strong
but payout and quote flip risk are unverified. USD/JPY remains shadow
only. Neither shadow pair can deliver to Telegram, trigger two loss
protection, or affect GBP/USD headline reporting. Historical rows for
all pairs remain preserved.

## Telegram delivered history, 2026-12-31

Franklin asked to see only history of trades that arrived on Telegram.
The trader page history and `forex.history` API field now contain only
rows with `delivered = 1` and `telegram_sent > 0`. Shadow, suppressed,
stale, recovered, rollover and protection blocked rows are excluded.
`forex.telegramHistory` carries the same list with delivered timestamp,
pair, direction, tier, technique, entry, expiry, result and units.
`forex.telegramHistoryCount` is the exact delivered count. Historical
delivered forex pairs remain visible because they actually arrived on
Telegram. New live delivery remains GBP/USD only, EUR/GBP and USD/JPY
remain shadow, and crypto updates remain off.

## Weekend repair, 2027-01-02

Franklin approved the weekend plan on 2027-01-02. Three changes shipped
together. GBP/USD only live, EUR/GBP and USD/JPY shadow, crypto updates
off, 1 minute reading, 5 minute expiry, sessions internal only and
Telegram history delivered only all remain unchanged. Franklin switch
was not touched and delivery was not paused.

Cycle driver: the old design held a 65 minute loop as a child of a
scheduled worker. Workers were terminated mid window with SIGTERM and
some hourly occurrences arrived late or not at all, so boundaries were
missed live, recovered as shadow, and one boundary on 2027-01-01 20:15
UTC was dropped unrecovered. The driver is now a detached supervisor
process pinging the cycle endpoint every minute, with a single instance
lock, heartbeat log and state file. Two short watchdog schedules check
the heartbeat and restart the supervisor if it is dead or stale. No
long loop lives inside a scheduled worker any more. Residual risk: a VM
restart kills the supervisor until the next watchdog run, at most 30
minutes by schedule.

Holiday market clock: spot forex has no central exchange and most bank
holidays only thin liquidity, so they stay open. Full closures are
Christmas Day, New Year's Day and Good Friday for GBP/USD, each from
22:00 UTC the evening before to 22:00 UTC on the holiday, merging with
the weekend when they touch. That recognises the Thursday night New
Year close of 2026-12-31 22:00 UTC reopening Sunday 2027-01-03 22:00
UTC. Observed weekday shifts apply when Christmas or New Year falls on
a weekend. Stats expose holiday and closedReason. Pocket Option own
holiday schedule remains unverified.

GBP/USD confirmation shadow lane: dominant direction, confirmation
zones, pullback continuation or break and retest reversal, invalidation
and market imperfection tolerance from binary-confirmation.js now write
their own forward record in binary_forex_confirmation_shadow when score
is at least 50, on the live boundary only, never recovered and never
rollover. RSI is stored as one feature and decides nothing in the lane.
Settlement uses the same GBP/USD series at 5 minute expiry with no extra
feed credits. Stats expose forex.confirmationShadow with record, profit
factor, net units, loss chains, frequency, kind and similarity band
splits and the promotion bar. The trader page shows the lane beside
Telegram delivered history, clearly shadow only. It never sends
Telegram, never gates delivery, never triggers protection and never
enters Telegram history, delivered record, shadow record or daily
breakdown. Naive confirmation entries measured 47.98% at 5 minute
expiry over about 5,500 in walk forward work. Promotion needs at least
200 settled forward trades above 55.6% break even and Franklin
decision. Target remains 80% and no measured cell reaches it.
