# Security, UI and platform upgrade — 2026-12-22

Franklin: "run security checks, Improve the UI, and upgrade VOLTRON"

## Security audit result

No critical findings: no auth bypass, SQL injection, XSS, or committed
secret. Auth core (scrypt, hashed 256-bit sessions), parameterised SQL,
CSRF origin checks, CSP/headers and quota claims were already sound.

Fixed in this change:
- Public OddsPapi sync: attempt claim recorded before spending, 2-hour
  gap after a failed attempt, in-progress block. Repeated public pokes
  can no longer burn the monthly quota through failing syncs.
- Public booking-code sync: attempts open at 07:00 WAT, so small-hours
  pokes cannot spend the day's four attempts before the fixtures sync.
- SportyBet access probe routed through the in-flight-deduping cache.
- Telegram linking: arbitrary chat-ID linking removed (unlink only);
  deep link is now a signed payload expiring in 15 minutes, never the
  bare account id; the previously linked chat is notified on a move.
  Webhook secret compared in constant time.
- `POST /api/daily` (queues a prediction job) requires sign-in.
- Session cookie `Secure` unless explicitly in development; expired
  sessions pruned and concurrent sessions capped at five on login.
- HSTS + COOP on static pages; upstream error bodies no longer echoed
  in public sync responses; dead dependencies (`zod`, `cors`) removed.

Known remaining, Franklin's steps: rotate the TiDB password (pasted in
chat 2026-12-17) and the OddsPapi key (pasted 2026-12-20) — values are
never read or stored by Muse. Longer-term recommendations: email
verification before automation/Telegram, password reset route, shared
rate-limit store, stats aggregation caching as history grows.

## UI

- Sessions no longer displayed anywhere (standing rule): chips, the
  by-session table, history tags and signal reasons stripped; session
  logic stays internal.
- Contrast: muted text token darkened (#5b6b62); trader-page contrast
  failures 215 → 0 in the rendered audit, bookings halved.
- Boundary checks show the last four, earlier ones behind a disclosure
  (trader phone page 14,626px → 13,848px).
- Bookings section heading stacks above its status chip on phone
  (was word-per-line); disclosure tap targets 44px; auth inputs 16px
  (no iOS focus zoom); sub-$10 prices render 4 decimals.
- Forex ATR reason now says "at entry", so it cannot contradict the
  card's current gate reading.

## Upgrades

- Dependencies already at latest patch/minor in the lockfile; dead
  packages removed. Major upgrades available but not shipped blind:
  React 19, Vite 8, Express 5, helmet 9 — each wants its own tested PR.
- `npm audit` could not run in this environment (registry policy);
  run it from CI.
