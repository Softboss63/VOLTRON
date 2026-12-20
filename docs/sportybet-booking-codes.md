# SportyBet booking codes

Franklin's instruction (2026-12-20): the booking system should book the
selections and provide a code he can paste into SportyBet to view them. The
access probe that day (PR #60) got a clean 200 with 419 fixtures, so the
code sync runs — once a day, politely, and only for share codes.

## How a code is made

`GET /api/sportybet/codes` is the only route that talks to SportyBet for
codes. A TiDB claim (`sportybet_code_claims`, one row per Lagos day and
sync version) lets it run at most once a day however often it's poked.
Schedule it once a day shortly after the OddsPapi sync, for example around
07:35 WAT.

The sync is pool-first, because booking finished tickets leg by leg would
kill a whole ticket on one team-name mismatch:

1. It fetches the SportyBet soccer catalogue once, with a timeline that
   covers the stored pool (at most 168 hours).
2. It matches each stored OddsPapi fixture that isn't about to kick off.
   Exact name matching runs first; the fallback compares distinctive club
   tokens for both teams at the same kickoff, so "TSG Hoffenheim" finds
   "Hoffenheim" while Manchester City never becomes Manchester United.
   Unmatched fixtures are logged with whatever SportyBet listed at that
   kickoff, so any future alias comes from evidence, not a guess.
3. It reads event details only for matched fixtures, with a gap between
   calls, and keeps only legs SportyBet actually offers right now. Stored
   labels map strictly: both teams to score, 1X/X2/12 double chance, and
   whole or half totals lines. Straight wins and quarter lines map nowhere.
4. The daily slips and odds ladder are built from that bookable pool under
   the usual rules — no straight home/away, combined 3.00+, one leg per
   game, pre-match only, today-first (Africa/Lagos). Odds, team names and
   kickoffs are SportyBet's; probabilities stay de-vigged market estimates
   and the page says so.
5. Each ticket gets one `orders/share` code. The code must reload with
   every exact selection open and unexpired, or the ticket shows its
   selections and the reason instead. Codes are never invented.

A typical run costs the catalogue pages, one event call per matched
fixture, and two calls per ticket (share plus reload). The sync result and
the page both report the exact upstream call count.

## Failure behaviour

A 19411 stops the whole sync. The failure is cached in TiDB and today's
claim stays taken, so polls can't turn a rate limit into hammering, and the
backoff runs to the next Lagos midnight. A run that produces no verified
code never overwrites real codes; a run rate-limited partway through keeps
the codes it verified and labels the rest.

Page loads never call SportyBet. `/api/bridge` reads stored codes and
checks them at read time: an expired code with future games keeps the
selections and says the code expired, while a kicked-off game withdraws
the ticket entirely. When nothing usable remains, the stored-pool slips
and ladder take over as copyable selections, with the real reason attached.

## Switches

The code sync has its own switch: `SPORTYBET_BOOKING_CODES=off` stops it.
It defaults on. `SPORTYBET_AUTOMATION` still governs the old boards,
booking scans and staking, and this change doesn't touch it — the gated
client also blocks the raw catalogue/event/share primitives, so nothing
reaches SportyBet through a side door.

## Hard lines

No login, session, OTP or captcha. No proxies or IP rotation. No bet
placement or staking: Franklin reviews each ticket in SportyBet and places
any bet himself. A code exists only when SportyBet's own share response
created it and the reload verified every selection.
