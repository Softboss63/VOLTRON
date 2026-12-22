# OddsPapi daily fixtures

Franklin's instruction (2026-12-20): use OddsPapi for daily fixtures — call
for the information, store it in the database, then make predictions from
the stored data, so the system makes judicious use of the allocated usage.
That's exactly the shape here. One function talks to OddsPapi, at most once
a day; slips, status and the page read TiDB only, so a page load can never
spend a request.

The key lives only in `ODDSPAPI_KEY` in Vercel Production. It isn't in the
repo, the database, logs, or error messages (errors never echo the request
URL, because the URL carries the key).

## Quota budget

Docs checked 2026-12-20 at oddspapi.io/docs. The free plan is 250 requests
a month, one call equals one request whatever it returns, and processed
errors count too. `/account` is unmetered and stays reachable after the
quota runs out. The free quota resets at 00:00 UTC on the 1st.

A normal day costs six billable requests at most:

| Call | Requests | Why |
|---|---|---|
| `GET /v4/account` | 0 (unmetered) | Plan, `request_count`, and which bookmakers the key actually carries |
| `GET /v4/fixtures` × ≤5 | ≤5 | One per league, because the endpoint takes a single `tournamentId`. Fourteen-day window, `statusId=0`, `hasOdds=true` |
| `GET /v4/odds-by-tournaments` | 1 | Every league that has fixtures in one call (up to 5 `tournamentIds`), one bookmaker, every market in one response |

Discovery (`/tournaments` + `/markets`) runs only when the cached catalogue
is missing or over 30 days old, so roughly two requests a month. Worst
month: 31 × 6 + 2 = **188 of 250**, leaving real headroom for a failed call
or a manual re-sync. Per-fixture `/odds` is never used; the docs warn a
single Premier League game can return 70MB or more across all bookmakers.

Three guards sit on top of the arithmetic, because errors count and the key
might get used elsewhere:

1. The sync refuses to run again within `ODDSPAPI_SYNC_MIN_HOURS` (default
   20) of the last success, and it decides that from the database before
   making any call at all.
2. Before spending anything it compares our own monthly counter with
   OddsPapi's `request_count`, takes the higher, and refuses a sync it
   can't afford whole. Our ceiling is 240, so we stop ourselves before
   OddsPapi's hard 429.
3. Calls are spaced past the documented 0.5-second per-endpoint wait,
   because a `RATE_LIMITED` rejection still counts against the quota.

What a failed sync spent still goes on the counter. A guard that only
counts successes is theatre.

## What's stored

- `oddspapi_fixtures` — one row per fixture, upserted by `fixture_id`:
  league, teams, kickoff, status, fetch time.
- `oddspapi_odds` — the legs worth keeping, keyed by fixture, market and
  outcome: market, plain-English label, line, decimal odds, de-vigged
  probability, bookmaker.
- `oddspapi_state` — one JSON row: cached catalogue (league IDs matched by
  slug and country, trimmed market list), chosen bookmaker, monthly request
  counter, last sync, last error.

Empty responses never overwrite real data. A league with no fixtures keeps
yesterday's rows and doesn't get priced; odds are replaced only for
fixtures the current sync actually priced; fixtures with not one usable
price count as a named failure, not a sync. Rows for games more than two
days past kickoff get cleaned up.

A league with nothing in the window answers `404 FIXTURE_NOT_FOUND` rather
than an empty list — learned the hard way on 2026-12-22, when the Christmas
break sync died on the first empty league and priced nothing. That 404 is
treated as zero fixtures for that league and the sync continues with the
rest. Only when every league is empty does the sync fail, honestly, keeping
the last good sync's timestamp so stored data keeps its real age on the
page. The lookahead is 14 days for the same one-request-per-league cost, so
a thin week still reaches the next real fixture round (Boxing Day).

## Markets and Franklin's rules

The catalogue keeps full-time, two-way, non-player-prop markets only:
**totals, both teams to score, and double chance**. Straight 1X2 is out by
Franklin's first booking rule, and so is the straight win hiding inside a
two-way double-chance market — the pair still de-vigs honestly, but only
the 1X/X2/12 side can become a leg. Asian spreads stay out for now because
the docs don't state the handicap sign convention per outcome, and a
mislabelled handicap leg is worse than one market fewer; revisit once a
live response shows `bookmakerOutcomeId` values we can verify against.

Each two-way market is de-vigged so its probabilities sum to 100. Totals
keep the main line plus the most balanced other line rather than the whole
ladder, which would just let the slip builder pick 1.05 legs.

Slips themselves didn't change. `buildDailySlips` still enforces no
straight home/away, multiple games, combined 3.00 or more, pre-match never
mixed with live, and today-first in Africa/Lagos with labelled fallback
windows. It simply gets its legs from the database now.

## Source and fallback

`dailySelections` serves OddsPapi slips when stored data is at most 36 hours
old and can actually build a slip. Otherwise the existing The Odds API
bridge (`server/bridge.js`) serves, and its source line says plainly that
it's the fallback and why — key not set, no sync yet, data too old, or no
qualifying slip. The Bookings page shows requests used this month, the last
sync time, and any last sync problem. SportyBet automation stays off; this
module makes zero SportyBet calls and never issues a booking code.

One bookmaker prices everything, chosen from what `/account` says the key
carries rather than guessed: SportyBet first if the plan has it, then
`pinnacle+30` (the documented self-serve Pinnacle slug, 30-second delay —
irrelevant at a daily cadence), then Pinnacle, bet365, 1xbet, then whatever
the plan offers.

The first live sync on 2026-12-20 found SportyBet on Franklin's key, which
sounds ideal, but it priced only 12 usable legs across 38 fixtures — too
thin to build a slip. So the sync walks the preference list, at most three
books, until one yields at least ten priced games, and records what each
book actually returned (`bookAttempts` in the state and health output).
That makes a realistic day seven requests when the first book is thin, and
the absolute worst month 31 × 8 + 2 = 250, which the 240 ceiling would trim
at the very end. In practice quiet leagues and cached catalogues keep it
well under; watch the usage line on the Bookings page for the first month.

## Running it

`GET /api/oddspapi/sync` is the only route that spends quota. It's public
like the binary cycle so a scheduler can drive it, rate-limited, and the
daily window makes extra pokes harmless. A Muse schedule hits it once each
morning Lagos time. `/api/health` carries the OddsPapi status — configured,
bookmaker, leagues, data age, usage — without a login.

## Later, deliberately

Scores and settlements would cost roughly one or two requests a day more,
which the headroom can afford, but nothing consumes them yet: slips are
manual and settlement belongs to SportyBet. When Voltron starts grading its
own slips — the calibration work that would make edge and Kelly honest —
`/scores` for yesterday's stored fixtures is the natural next call.
Historical odds are free and don't count against quota, which makes them
the right source for that backtest when the time comes.
