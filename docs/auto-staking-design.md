# Full auto-staking design

Status: **design only — no bet placement is implemented by this document.**
Owner approval of the open decisions at the end is required before any
staking code is written, and the compliance gate in Phase 0 must pass first.

## Goal

Voltron scans at a configured interval, builds qualifying tickets, books them
on SportyBet, and — only in auto-stake mode, within strict pre-approved
limits — places the stake on the owner's behalf, with a kill switch that
stops all further placements immediately.

## Current state (2026-12-17)

Already implemented:

- 60-second scan loop (`server/automation.js`), prematch + live, 5-leg
  qualifying accas, no fixture/option repeats across a day's tickets.
- SportyBet booking-code creation and verification (`server/sportybet.js`,
  `orders/share`). A booking code is **not** a placed bet; no money moves.
- Stake sizing from bankroll/goal/limits (`src/stake.js`): max stake,
  monthly stake budget, monthly loss limit, exposure caps.
- Booking records, 12-hour expiry, settlement checks, Telegram notifications.

Missing:

- The scan worker does not run on Vercel
  (`scheduled = process.env.VERCEL !== '1'`), so production cannot scan
  continuously today.
- No SportyBet login/session, balance check, or bet-placement call exists.
  The stored phone number is not used for staking.

## Principles

1. **Fail closed.** Any doubt — stale odds, unknown balance, expired
   session, missing limit, worker heartbeat lost — means no stake.
2. **Dry-run by default.** New staking logic ships in dry-run mode and only
   moves to real money after an explicit owner decision and a review period.
3. **Kill switch everywhere.** UI toggle, Telegram command, and a global
   environment flag; checked immediately before every placement.
4. **Never double-stake.** Idempotency keys, database uniqueness, and a
   placement state machine. An unknown outcome is reconciled by a human,
   never retried automatically.
5. **No secrets in git or chat.** SportyBet credentials/session material are
   never committed, logged, or sent through chat.
6. **Audit everything.** Every candidate, decision, limit check, placement
   attempt, and outcome is recorded and summarised to the owner.

## Modes

| Mode | Behaviour |
| --- | --- |
| `off` | No scanning, booking, or staking. |
| `booking` | Current behaviour: scan, book, notify. Owner stakes manually. |
| `dry-run` | Full staking pipeline runs, but the placement call is replaced by a recorded simulation. |
| `confirm` | Ticket is booked and sent to the owner (Telegram/UI); staking happens only after explicit approval within a short window. |
| `auto` | Staking happens automatically, only inside every limit below. |

Mode is per account, stored in the database, and downgrading to a safer mode
takes effect immediately. Upgrading to `auto` requires re-entering the limits
and an explicit confirmation.

## Architecture

```text
Vercel (UI + API) ── settings, kill switch, audit views
        │
TiDB ───┴── automation_settings, automation_bookings,
            stake_attempts, stake_audit_log
        │
Always-on worker ── scan tick → candidate → booking → limit checks
        │                                          → placement → reconcile
        ├── SportyBet adapter (booking: existing; staking: new, isolated)
        └── Telegram (alerts, /stop kill switch, daily summary)
```

- The worker runs outside Vercel (small always-on service) or as a scheduled
  job hitting a protected endpoint. It holds a database lock per tick (the
  existing `GET_LOCK` pattern) so overlapping workers cannot both stake.
- The staking adapter is a separate module from booking, behind an interface
  with a mock implementation for tests and dry-run.
- The worker writes a heartbeat every tick; if the heartbeat is stale, the
  UI shows automation as unavailable and no staking is attempted.

## Limits (all must pass before a stake)

Proposed starting values — owner to confirm or change:

| Limit | Proposed default |
| --- | --- |
| Scan interval | 15 minutes |
| Max tickets staked per day | 2 |
| Max tickets per interval | 1 |
| Cooldown between stakes | 4 hours |
| Max stake per ticket | Lower of suggested unit and 1% of bankroll |
| Max daily exposure | 2% of bankroll |
| Monthly stake budget / loss limit | Existing accounting settings (required, no default) |
| Consecutive-loss stop | Pause auto mode after 3 settled losses in a row |
| Odds movement tolerance | Abort if combined odds drop more than 3% since booking |
| Ticket expiry | Abort if the booking code expires within 10 minutes |
| Balance floor | Abort if SportyBet balance would fall below an owner-set floor |

Limits are evaluated against **reserved + placed** stakes, in a transaction,
so concurrent ticks cannot each pass against the same budget. Changing a
limit upward takes effect the next day; lowering a limit or pausing takes
effect immediately.

## Kill switch

Three independent switches, any one stops staking:

1. **UI toggle** — sets mode to `off` (existing automation switch, extended).
2. **Telegram `/stop`** — same effect, for when the owner is away from the UI.
3. **Global env flag** — `AUTO_STAKE_ENABLED=false` on the worker disables
   placement for every account regardless of database settings.

The worker checks all three immediately before the placement call, not just
at scan time. A stake already submitted to SportyBet cannot be recalled;
the kill switch prevents the *next* one and says so in its confirmation.

## Placement state machine

```text
candidate → booked → stake_pending → placing → placed → settled
                              ↘ failed (safe to abandon)
                              ↘ unknown (human reconciliation required)
```

- `stake_pending`: limits passed, budget reserved in TiDB.
- `placing`: placement request sent. Written **before** the network call,
  with a unique idempotency key (`account_id + booking_code`).
- `placed`: SportyBet confirmed; store ticket reference, actual stake,
  actual odds, and balance after (if available).
- `failed`: SportyBet definitively rejected (closed market, insufficient
  balance). Budget reservation released; no retry on the same ticket.
- `unknown`: timeout or ambiguous response. Budget stays reserved, auto
  mode pauses, owner is alerted to check SportyBet manually. **Never**
  auto-retry an unknown placement.

New tables: `stake_attempts` (one row per placement attempt, unique on
account + booking code) and `stake_audit_log` (append-only decision log).

## Session and credential handling

- First, Phase 0 checks SportyBet's terms and account rules for automated
  staking. If automated placement is prohibited, this design stops at
  `confirm` mode.
- The owner authenticates themselves; Voltron never asks for the SportyBet
  password in chat or stores it in the repository.
- Any session material is encrypted at rest, scoped to the worker, and
  expires. OTP/captcha challenges pause auto mode and alert the owner —
  they are never bypassed or solved by a third-party service.
- Session expiry, login from a new device, or a SportyBet security warning
  immediately downgrades the account to `booking` mode.

## Notifications

- Before staking (confirm mode) and after every placement: ticket code,
  selections, stake, combined odds, potential payout, limits remaining.
- Immediate alert on: unknown outcome, kill-switch activation, session
  expiry, consecutive-loss stop, balance-floor abort.
- Daily summary: tickets booked/staked, total staked, settled profit/loss,
  current mode and limits.

## Testing

- Unit tests for every limit, the state machine, and kill-switch checks,
  using the mock staking adapter (no real SportyBet calls in tests).
- Duplicate-tick and concurrent-worker tests proving one stake maximum.
- Unknown-outcome test proving no automatic retry and budget stays reserved.
- Dry-run period (proposed: at least 2 weeks) comparing simulated stakes
  against settled results before any real-money enablement.
- Existing workflow applies to every change: test, commit, push, deploy
  production to Vercel, and verify `/api/health` afterwards.

## Rollout phases

0. **Compliance gate** — confirm automated staking is allowed; otherwise
   stop at confirm mode.
1. **Always-on booking worker** — scanning/booking/notifications run in
   production; owner still stakes manually.
2. **Dry-run staking** — full pipeline, simulated placement, daily reports.
3. **Confirm mode** — owner approves each stake; measure approval latency
   and odds movement.
4. **Auto mode with tiny caps** — smallest meaningful stake cap, reviewed
   after the first settled tickets before any limit is raised.

## Open decisions for the owner

1. Scan interval and max tickets per day.
2. Max stake per ticket (naira cap, in addition to bankroll percentage).
3. Daily exposure cap and balance floor on SportyBet.
4. Prematch only, live only, or both.
5. Confirm-mode approval window and whether stakes above a threshold always
   need confirmation even in auto mode.
6. Where the always-on worker should run (and its monthly cost ceiling).
