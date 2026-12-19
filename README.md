# Voltron

React + Vite frontend and Node + Express API. Soccer and Basketball tabs show ESPN public scoreboard fixtures and live scores. MySQL/MariaDB locally, or TiDB Cloud in production, stores fixtures, historical results, pre-match analyses, the latest in-play snapshots and the Accounting ledger. Browser-specific picks persist in `server/data/slips.json`. See [docs/tidb-migration.md](docs/tidb-migration.md) for the TiDB setup and migration steps, and [docs/auto-staking-design.md](docs/auto-staking-design.md) for the proposed auto-staking design (design only; no bet placement is implemented).

Automated booking suggestions follow these rules: no straight home/away win selections; other markets (draw, double chance, totals, BTTS, correct score, handicaps) are allowed; multiple games can be on one ticket (5–8 legs, one per game), but pre-match and live games are never mixed on the same ticket; and the verified combined odds must be at least 3.00, adding games until the minimum is reached or discarding the ticket. The Bookings page paginates history five tickets at a time. Tickets settle automatically from SportyBet results (checked by the worker and, on Vercel, when the bookings page loads) — there are no manual Won/Lost controls. Automated staking is per user, sized from each user's Accounting page with strict limits and a kill switch, in dry-run or confirm mode. The kill switch also trips automatically after 3 settled Voltron losses in a row, pausing scans and staking for the rest of the day; Voltron resumes by itself at the next Africa/Lagos midnight with the loss streak reset. The manual kill switch stays on until the owner releases it; SportyBet's terms prohibit automated betting, so no bet is placed automatically — the owner approves and places the stake themselves. Ticket updates also pop up in Telegram through the Voltron bot — new booking codes with a SportyBet link, won and lost results, and the kill switch when it trips — once `TELEGRAM_BOT_TOKEN` and `TELEGRAM_BOT_USERNAME` are set in the host environment; the bot's name (Voltron), site-matching description and webhook are configured from code on startup, and users link a chat from the Bookings page.

## Run locally

Install Node.js 22+ and run:

```sh
npm install
npm run dev
```

Open `http://localhost:4173`. The Express API runs on `http://localhost:4000` and Vite proxies `/api` requests during development.

For production:

```sh
npm run build
npm start
```

With XAMPP MySQL running, use `npm run db:setup` to create or update the `voltron` schema and verify the dedicated app account. Setup preserves existing rows. Credentials are saved in `.env`. Use `npm run db:check` to verify the connection. For TiDB Cloud, set the `TIDB_*` variables instead (see `.env.example`) and run `npm run db:setup -- --schema` to create the tables.

### Accounting

Open **Accounting** to record, settle, edit or delete a ticket. For a won ticket, enter the gross payout including the original stake. A void ticket refunds the stake, while a pending ticket reduces the available balance until settlement. The available balance is the opening balance plus settled net profit minus pending stake. Settled ROI uses the stakes on won and lost tickets.

The ledger supports date filters, monthly stake and net loss tracking, and a profit target with an optional end date. Limits flag recorded activity. The ledger uses the same browser identifier as My Picks, so use the same browser profile to access your entries. It is intended for local use.

## Current integrations and limits

### Live scoreboard and daily workflow

TheSportsDB free feed has been replaced in the active workflow by ESPN public scoreboard endpoints. Soccer uses ESPN's all-competitions scoreboard; basketball covers NBA, WNBA, NCAA men and NCAA women. This is not worldwide coverage or a contracted production API. Public endpoints can change or fail. No provider key is required, and no new paid subscription is configured.

- The API collects today's fixtures at startup and every minute while running. The browser refreshes scores every 30 seconds. All competitions appear by default, with live games first and filters for live, upcoming, finished and predictions.
- The selected day and displayed times use Africa/Lagos. Yesterday's US schedule is also fetched so overnight basketball games land on the correct local day. Choose tomorrow for NBA games starting after local midnight.
- A background job checks every fixture, reads completed current-season schedules for both teams and up to four opponents, runs the existing soccer/basketball models, then saves an immutable daily analysis before displaying it. The history sample is incomplete and explicitly labeled. Requests are serialized, deduplicated and cached (scores: 30 seconds; history: one hour).
- The browser polls saved results/progress every three seconds. Concurrent requests share the job. Saved analyses survive API restarts; failed analyses can be retried. MySQL errors are displayed and never count as successful saves. Keep XAMPP MySQL and the API running for automatic daily collection; this is not an OS-level scheduler.
- Only pre-match fixtures are analyzed. Existing snapshots remain visible after kickoff, but missing past predictions are never backfilled using later evidence. Cup competitions with little same-competition history can abstain. Neutral-site matches are not analyzed; soccer extra-time/penalty results and basketball preseason games are excluded from training.
- Markets at or above a **70% uncalibrated model estimate** are highlighted. This threshold is a display rule, not demonstrated accuracy or a guarantee. If none qualify, the app says so and still exposes other estimates. Fair odds are mathematical prices, not available bookmaker offers.

Endpoints: `GET /api/fixtures?date=YYYY-MM-DD`, `GET /api/daily?date=YYYY-MM-DD`, `POST /api/daily?date=YYYY-MM-DD` (retry), and `GET /api/predictions/:id` (saved snapshot). Dates are limited to 31 days either side of today. Run `npm run db:setup` after upgrading to add the predictions table without dropping existing data.

### In-play analysis

**Live games** lists games in progress, including matches that started on the previous Lagos date. **Upcoming fixtures** lists scheduled games with future kickoffs and shows saved pre-match forecasts. **Results** shows completed fixtures and has a separate filter for postponed games or fixtures whose kickoff has passed without a live update.

The live soccer card shows the most likely regulation final score, alternative scores and win/draw/loss estimates. The model conditions on the current score and remaining time, with shots on target weighted more heavily than total shots, possession or corners. It also uses red cards, opponent cautions and confirmed player departures. Goal scorers and players who registered shots on target can influence the departure adjustment. Injury reports about stoppages or team availability appear as context. The model applies an injury adjustment only for an explicitly identified injury substitution. These are heuristic adjustments. They have yet to be calibrated on live match data. [Research on score state and red cards](https://arxiv.org/abs/2312.04338) and [research on in-game win probability](https://arxiv.org/abs/1906.05029) informed the choice of inputs.

A stale or unusable clock pauses projections. Missing statistics appear as a dash. MySQL stores the latest snapshot. Use `GET /api/fixtures/live` to load the live board and `GET /api/live/:id` to load a match outlook.

The older API-Football adapter and its checks remain in the repository, but the daily job does not call it or spend its quota. Existing keys remain server-side.

### Prediction engine and evaluation

Daily pre-match analysis now uses a **Low history · Low-confidence baseline** when valid team/league history is below the full-model minimum. The badge appears on the match card. League scoring rates blend weighted observations with 10 assumed prior games; team venue rates blend observations with 8 league-prior games. Expected scores average own scoring and opponent conceding rates. Soccer uses Poisson markets; basketball uses normal total/margin markets with variance floors. With no history these are prior-only estimates, not learned team strengths.

Assumed home/away scoring priors: soccer 1.4/1.1 goals; NBA 114/111, WNBA 82/80, NCAA men 75/72, NCAA women 70/67 points. These are explicit modeling assumptions, not empirically calibrated estimates. Unsupported basketball leagues, invalid fixtures and neutral venues remain unavailable. Previously saved abstentions can be upgraded before kickoff; existing forecasts and past games are preserved. Backtests retain their original strict-history defaults.

- Soccer: regularized Poisson attack/defence fitted jointly against opponents, individual home/away effects, learned league home advantage and 90-day recency weighting. H2H games enter once, without arbitrary extra weight. Draw, double chance, totals and BTTS come from one normalized score distribution.
- Basketball: venue scoring/conceding splits shrunk toward league averages; normal total/margin approximation with empirical variance floors. Totals and nonzero spreads only. Overtime settlement must match the data.
- Fair decimal odds are `1 / probability`, not bookmaker quotes. `server/odds.js` provides proportional margin removal for complete mutually exclusive markets and expected return; no live odds feed or value-bet claim is connected.
- Lineups, injuries, player impact, basketball pace/rest and neutral venues are not modeled. These limitations are explicit in results. No calibrated accuracy or profit claim is made.
- `npm test` runs deterministic mathematical and leakage-safety checks. `npm run backtest -- games.json` evaluates normalized real history chronologically, reporting Brier/log loss, coverage and reliability bins against expanding league frequencies. `server/import-football-csv.js` imports Football-Data unquoted CSV rows; it conservatively treats all same-day games as simultaneous.

Research reference: [penaltyblog's published model overview](https://penaltyblog.readthedocs.io/en/latest/models/overview.html). Implementation is original JavaScript; this is independent Poisson, not a fitted Dixon–Coles low-score-correlation model or a replica of a proprietary system.

#### Initial real-data check (2026-12-01)

Source: [Football-Data Premier League 2025–26 CSV](https://www.football-data.co.uk/mmz4281/2526/E0.csv). 380 completed fixtures; 320 predictions, 60 abstentions (84.2% coverage). On identical predicted fixtures, lower Brier is better:

| Market | Voltron Brier | League baseline Brier | Voltron log loss | Baseline log loss |
| --- | ---: | ---: | ---: | ---: |
| Draw | 0.20096 | 0.19908 | 0.59360 | 0.58818 |
| Over 2.5 | 0.26656 | 0.24862 | 0.72860 | 0.69040 |

The model did **not** beat the baseline. This single-season development check is not independent validation, does not compare bookmaker prices, and is not evidence of profitability. Further development needs separate training/tuning/holdout seasons and reliable lineup/odds snapshots; basketball has not been empirically backtested.

My picks opens the SportyBet Nigeria booking dialog. Generate booking code matches each fixture and exact market against SportyBet, reserves the slip, then reloads the returned code to verify every selection. Unsupported or closed selections produce an error instead of a substituted pick or fabricated code. Copy the code into SportyBet's Booking Code field and select Load, or use Open in SportyBet. Creating a code does not place a wager. No production authentication is implemented.

A project-local Node runtime is available if Node is not globally installed:

```sh
PATH="$PWD/node-v22.16.0-darwin-x64/bin:$PATH" npm run dev
```
# VOLTRON

The Binary Expert Trader page (sidebar) shows crypto (BTC, ETH, SOL, XRP) and forex (EUR/USD, GBP/USD, USD/JPY, AUD/USD, XAU/USD) 5-minute CALL/PUT signals for Pocket Option and Binomo, computed from Coinbase/Yahoo spot candles with EMA trend, momentum and RSI confluence; a signal only fires when all three agree. New signals are stored once per 5-minute window, settled against the spot price at expiry, and dropped into linked Telegram chats. Educational only, not financial advice; OTC prices can differ and no trade is placed automatically.

Performance: boards, the live feed and binary prices go through a shared cache (`server/cache.js`) — Redis via Upstash REST when `UPSTASH_REDIS_REST_URL`/`UPSTASH_REDIS_REST_TOKEN` (or `KV_REST_API_*`) are set, in-memory otherwise — with TTLs, stale-if-error and in-flight dedupe. Public board responses carry CDN cache headers, hashed assets are immutable-cached, heavy pages are code-split, and the DB pool uses keep-alive.

Binary analysis (`server/binary-analysis.js`) scores bullish and bearish evidence separately on 1-minute OHLCV: EMA stack, market structure and breaks, swing support/resistance with touches and room to move, candlestick patterns, rejection wicks, MACD, RSI/stochastic/Bollinger reversal weight, ATR-normalised momentum, VWAP, and a low-volatility filter. Overbought price at resistance can therefore signal PUT inside an uptrend, and split evidence means no signal. **Confidence floor: the trader never emits a signal below 70% confidence** (`MIN_SIGNAL_CONFIDENCE` in `server/binary-analysis.js`, enforced again in the router before anything is stored or sent to Telegram). Weaker setups show as NO TRADE / waiting on the page and in the API (`minConfidence: 70`); historical entries below the floor remain in the record but are not actionable signals. The page prominently lists the **last 10 predictions with WIN/LOSE outcomes and the win/lose ratio** against a 90% target. **Adaptive quality gate:** when the last-10 settled win rate is below 90% (with at least 5 decisive results), the trader tightens honestly — the effective confidence floor rises above 70% (80% win rate → 75% floor, capped at 88%), conflicting evidence is tolerated less (max 2, or 1 below a 70% win rate), and assets/directions losing recently in the last 20 settled signals must clear an extra bar. As the win rate recovers to 90%+ the gate relaxes back to 70%, never below. Learning uses only settled stored signals; the adaptation state and reason are shown on the page and in the API (`adaptation`, `effectiveMinConfidence`, `last10Predictions`). This is feedback control to trade less and cleaner when results slip — it cannot guarantee a 90% win rate, and fewer signals while tightened is expected.

**Three strategy gates (2026-12-18):** a high score alone no longer emits anything. `assessTradeGates` in `server/binary-analysis.js` requires (1) validated market levels — a level with 2+ touches behind price, at least 1.5× ATR of room to a strong opposing level (1× to a weak one), no chop in the middle of a tight range, and a breakout must be a close beyond the level held by a retest or a second close, never a wick through it; (2) confirmed direction — trend/breakout setups need EMA alignment, agreeing market structure or a break of structure, a confirming close, and MACD/momentum not actively opposing, while reversals need a confirming close away from the level plus a micro structure break or turning momentum; and (3) a candlestick pattern paired with a named strategy in the right location — reversal patterns (engulfing, pin bars, stars) count only at validated support/resistance, continuation patterns (marubozu, three closes, inside-bar break) only with the confirmed trend, and breakout patterns only on a confirmed break. An unmatched pattern earns no score at all. Signals name their strategy (for example "support rejection at … + bullish engulfing", "trend continuation", "confirmed breakout") on the page and in Telegram, and the API exposes `gates` so a waiting setup says exactly what's missing. The 70% floor and the adaptive gate still apply on top, so expect fewer, cleaner signals; this is stricter selection, not a guarantee of any win rate.

**Counting reset (2026-12-18):** at Frankin's request, that Lagos day's earlier Binary Expert Trader predictions were deleted and counting started afresh. `binary_signals.created_at` is stored in UTC (`UTC_TIMESTAMP(3)`), so the deleted window is exactly `2026-12-17 23:00 UTC` to `2026-12-18 23:00 UTC` (Africa/Lagos is UTC+1). A marker row in `binary_signal_resets` makes the reset run exactly once (`ensureBinaryDayReset` in `server/binary-trader.js`, triggered by `/api/health` or the binary router) and records how many rows were deleted and how many of that day remained. No other day's rows are deleted; earlier rows stay in the table but are excluded from history, last-10 performance and the adaptive gate by the reset epoch, so only predictions made after the reset count. `/api/health` reports the reset as `binaryReset`, and the trader page notes the fresh start.

**Automatic predictions — independent of SportyBet (2026-12-18):** the Binary Expert Trader has its own workflow and its own cadence; it does not wait for the SportyBet GitHub Actions sync, its schedule, or SportyBet's state in any way. Its primary driver is a dedicated 5-minute trigger (below) called by Muse's scheduler. Each cycle settles expired predictions against the expiry-minute candle close, then generates new ones under the 70% floor (revised from 75% at Frankin's request), three strategy gates and adaptive gate — no setup is forced, and non-qualifying assets stay NO TRADE waiting with the reason logged. At most one signal per asset per 5-minute window is stored, Telegram delivery to linked chats is awaited, and every cycle is recorded in `binary_automation_runs`. Delivery is reported truthfully per signal (`telegramSent`, `telegramAttempted`, sanitized `telegramErrors` in the cycle summary and `/api/health`): dynamic message text is HTML-escaped for Telegram (unescaped "EMA 9 < 21 < 50" reasons made Telegram reject PUT drops with 400 on 2026-12-18), `notified` is set only after Telegram accepts a send, and an unnotified signal is retried on a later cycle while it is still at least a minute from expiry — expired signals are never resent. `/api/health` reports the latest automatic cycle as `binaryAutomation` so flow can be verified without a login. The sports sync (`server/sync-once.js`) also calls the cycle as a harmless backup only; removing it would not affect the trader.

**5-minute cycle trigger (2026-12-18):** `POST /api/binary/cycle` (GET also works) is the trader's own independent driver, called every 5 minutes by Muse's scheduler. It is public but abuse-safe: a claim row in `binary_cycle_claims` (one primary key per 5-minute window) means at most one real cycle runs per window across all instances, extra pings return the recorded summary, and the response contains only stored/settled counts, the effective minimum confidence and waiting reasons — no user data or history. The 70% floor and all gates are unchanged.

## Feed worker (permanent rate-limit fix)

SportyBet rate-limits Vercel's shared egress IPs. `server/worker.js` is a
small always-on process with its own IP that polls the public SportyBet feed
(live every 4 minutes, pre-match every 5, backoff on failure) and writes
boards to TiDB `board_snapshots` and Redis. The Vercel app serves fresh
snapshots without calling SportyBet. Deploy it on Railway (`railway.json`),
Render (`render.yaml`) or any Docker host (`Dockerfile.worker`) with the same
`TIDB_*` env vars as Vercel (plus `KV_REST_API_*` if available). Local check:
`WORKER_DRY_RUN=1 npm run worker`.

SportyBet sync cadence: every upstream call (boards, booking codes, ticket status, live odds) goes through the 10-minute gate in `server/sportybet-sync.js`; boards persist in TiDB snapshots and duplicate to Redis, ticket results write to the database, and the UI shows a next-refresh countdown. The worker polls live, pre-match and ticket status every 10 minutes.

GitHub Actions sync (chosen over Render): `.github/workflows/sportybet-sync.yml` runs `npm run sync:once` every 10 minutes. Required repo secrets (Settings -> Secrets and variables -> Actions): `TIDB_HOST`, `TIDB_USER`, `TIDB_PASSWORD`; optional `KV_REST_API_URL`, `KV_REST_API_TOKEN`, `TELEGRAM_BOT_TOKEN`. Copy values from Vercel env settings; never commit them.

## Free licensed-API bridge (stopgap while official SportyBet access is pursued)

SportyBet rate-limits shared datacenter IPs, so Voltron can fall back to two
free licensed APIs. Neither issues a SportyBet booking code; selections are
entered manually. The polite SportyBet sync keeps running and takes over
again the moment it succeeds.

| Env var | Source | Free limits | How Voltron uses it |
| --- | --- | --- | --- |
| `FOOTBALL_DATA_TOKEN` | https://www.football-data.org/client/register | 12 competitions, 10 calls/min, delayed scores, no odds | Current fixtures when the SportyBet board is stale (>30 min) or missing, cached 15 min, labelled as bridge/delayed |
| `ODDS_API_KEY` | https://the-odds-api.com/ | 500 credits/month; 1 credit per market per region | Spreads+totals for Premier League, La Liga, Serie A, Bundesliga, Championship and NBA (6 leagues x 2 markets = 12 credits a refresh), 20-hour cache = ~1.2 refreshes/day, ~14.4 credits/day, ~432/month inside the 500 free quota |

Add both in Vercel (project Settings -> Environment Variables, Production)
and redeploy, or wait for the next deploy. GitHub secrets are not needed:
the bridge runs in the web app, not the sync workflow. Without the keys the
bridge is a graceful no-op and existing behaviour is unchanged. Bridge
tickets keep the booking rules: no straight home/away, at least 5 games,
combined odds 3.00+, pre-match only (never mixed with live), one leg per game.
Tickets are built today-first (Africa/Lagos): a today-only ticket is tried
first, then today + 48 hours, then 7 days, each labelled with its window, so
fixtures weeks away never pad a ticket when nearer games qualify. Cached
legs are re-ticketed on every read, so legs that have kicked off drop out.

Bridge keys configured in Vercel Production on 2026-12-18; redeploy to load them.
Note: football-data.org v4 treats `dateTo` as exclusive, so the bridge
queries a window around the Lagos date and filters to it; when the bridge
takes over a stale board it replaces stale soccer while saved basketball
stays, labelled with its age. A rate-limited SportyBet with no bridge
fixtures for the date returns an honest empty board, never a raw 429.

**SportyBet automation OFF + daily bet slips (2026-12-19):** at Frankin's
request, automated SportyBet booking is off until SportyBet grants official
API access. `sportyBetAutomationEnabled()` in `server/sportybet-sync.js` is
the single switch (default off): the gate makes zero upstream SportyBet
calls, booking scans/staking attempts/settlement checks do not run, and
`server/sync-once.js` exits 0 unconditionally while off (its binary backup
cycle is best-effort), so GitHub Actions stops sending routine failure mail
without anyone editing the workflow file. **To bring it back when access
lands:** set `SPORTYBET_AUTOMATION=on` in Vercel Production and in the
GitHub Actions environment, then redeploy. In the meantime the Bookings page
leads with **daily manual bet slips to choose from** — Safer, Balanced,
Bolder and Goals & points profiles built disjointly where the day allows,
each 5-8 games, no straight home/away, combined 3.00+, today-first, with a
copy-friendly selection list. Honest limits: bridge odds are a pre-match
spreads+totals snapshot refreshed about daily (12 credits/refresh, 20-hour
cache, ~432/month of 500); the free tier has no usable in-play odds, so no
slip is labelled live, football-data scores are delayed, and there is no
SportyBet booking code — Frankin enters his choice manually.
