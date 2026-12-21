# Bridge days still get soccer predictions (2026-12-21)

Franklin found crypto predictions and no soccer at all on 2026-12-21.
`/api/fixtures` had the day's four games from the football-data.org bridge,
while `/api/daily` sat idle with zero predictions.

The cause was an early return. When SportyBet failed and the bridge merge
succeeded, `loadSportyBoard` returned the merged board before the fixture
registration and `startDaily()` call at the bottom of the function. Every
day SportyBet rate-limited us — which is most days — the daily prediction
job never started. Crypto kept working because the binary trader is
independent of the fixture boards.

Board loading now lives in `server/boards.js` with its dependencies
injected, and every board leaves through one finish function that registers
its fixtures and, for the daily board, starts predictions. A new fallback
can't skip either again without visibly bypassing that exit.

## What a bridge prediction actually is

Bridge fixtures carry football-data team IDs and no ESPN league slug, so
`feed.history()` has no coverage for them and throws before any network
call. The daily job catches that and falls back to the labelled low-history
baseline — prior-only, 1.4 home / 1.1 away expected goals, the same numbers
for every game. That isn't a new degradation: SportyBet fixtures take the
same empty-history path by design. The page says "Low history ·
Low-confidence baseline" on every card, and the evidence panel says the
historical feed was unavailable. Giving these games real team history (an
ESPN name match, or football-data results within its free rate limit) is
the honest follow-up; it wasn't rushed into this fix hours before kickoff.

## The stale live board

The same shape existed on the live side: a merged bridge live board returned
without registering its fixtures, and the saved live board from December 19
(3,196 minutes old) presented its games as in play today. Games that kicked
off more than six hours ago are now retired from the live board, with the
board's age and the reason kept on screen, and today's saved matches take
their place when any are near kickoff. `src/match-stage.js` applies the same
six-hour limit in the page. An empty live section with an honest explanation
beats December 19 labelled "Live".

## Tests

`server/boards.test.js` covers the bridge board, the merged board, the
two-day-old live board, bridge live registration, and the page's staging.
All five failed on the old code (extracted verbatim first, so the failure
was the real behaviour) and pass now. The full suite is 152 tests.
