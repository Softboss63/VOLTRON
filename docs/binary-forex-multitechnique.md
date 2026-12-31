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
