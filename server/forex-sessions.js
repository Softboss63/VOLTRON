// Internal session intelligence for the forex shadow engine
// (2026-12-22, docs/binary-trader-forex-shadow.md). Franklin's direction:
// sessions make the engine smarter, they are not a display feature — so
// this module feeds tiering, suppression and the shadow log, and the page
// shows only a small tier tag on a signal card.
//
// Sessions are local-market hours, computed DST-correctly through Intl
// rather than fixed UTC offsets: the backtest that found the session
// effect used fixed-UTC windows (London+overlap 08–17 UTC, Tokyo 00–08
// UTC), which smears the true local opens by up to an hour across the
// year. Live tiering uses the real local hours below, so the measured
// labels attached to tiers are the closest backtested cells, not exact
// replications — the docs and the signal reasons say so plainly.
export const FOREX_SESSIONS = Object.freeze([
  Object.freeze({ id: 'sydney', label: 'Sydney', timeZone: 'Australia/Sydney', openHour: 8, closeHour: 17 }),
  Object.freeze({ id: 'tokyo', label: 'Tokyo', timeZone: 'Asia/Tokyo', openHour: 9, closeHour: 18 }),
  Object.freeze({ id: 'london', label: 'London', timeZone: 'Europe/London', openHour: 8, closeHour: 17 }),
  Object.freeze({ id: 'new-york', label: 'New York', timeZone: 'America/New_York', openHour: 8, closeHour: 17 }),
]);

const formatters = new Map(FOREX_SESSIONS.map(s => [s.id,
  new Intl.DateTimeFormat('en-GB', { timeZone: s.timeZone, hour: '2-digit',
    minute: '2-digit', hourCycle: 'h23' })]));

// Local minutes since midnight for one session's market at `ms`.
function localMinutes(session, ms) {
  const parts = formatters.get(session.id).formatToParts(new Date(ms));
  const hour = Number(parts.find(p => p.type === 'hour')?.value) % 24;
  const minute = Number(parts.find(p => p.type === 'minute')?.value);
  return hour * 60 + minute;
}

// Which sessions are active at `ms`, DST-correct. `primary` is the
// London/New York overlap when both are active (the backtest's strongest
// window), otherwise the most recently opened active session, otherwise
// null (the thin gap, when there is one). `openEvent` marks a session
// that opened within the last five minutes — one boundary interval —
// because session-open transitions were tested and did nothing, so the
// flag is logged for the forward record, never traded on.
export function forexSessions(ms) {
  const detail = FOREX_SESSIONS.map(session => {
    const minutes = localMinutes(session, ms);
    const open = session.openHour * 60, close = session.closeHour * 60;
    const active = minutes >= open && minutes < close;
    return { id: session.id, label: session.label, active,
      minutesSinceOpen: active ? minutes - open : null,
      minutesToClose: active ? close - minutes : null,
      openEvent: active && minutes - open < 5 };
  });
  const active = detail.filter(s => s.active);
  const overlaps = [];
  for (let i = 0; i < active.length; i++)
    for (let j = i + 1; j < active.length; j++)
      overlaps.push(`${active[i].id}+${active[j].id}`);
  const overlap = active.some(s => s.id === 'london')
    && active.some(s => s.id === 'new-york');
  const primary = overlap ? 'overlap'
    : active.length
      ? [...active].sort((a, b) => a.minutesSinceOpen - b.minutesSinceOpen)[0].id
      : null;
  return { active: active.map(s => s.id), primary, overlaps,
    minutesSinceOpen: Object.fromEntries(detail.map(s => [s.id, s.minutesSinceOpen])),
    openEvent: detail.filter(s => s.openEvent).map(s => s.id),
    detail };
}

export const sessionActive = (sessions, id) =>
  Boolean(sessions?.active?.includes(id));

// Session tier for one Strong signal. Prime when the pair is home-matched
// (GBP/USD while London is active, USD/JPY while Tokyo is active) or the
// London/New York overlap is active. The measured labels are the closest
// fixed-UTC backtest cells — home-matched pooled 55.9% (n=537) and
// London+overlap 56.5% (n=504) — because the live DST-correct definition
// is not the exact cell that was measured, and dressing it in that cell's
// precision would be fabrication. The forward shadow record, split by
// tier, is what decides whether prime means anything live.
export const FOREX_PRIME_LABEL = Object.freeze({
  tier: 'prime',
  note: 'Session tier: prime (home-matched or London/New York overlap). Closest measured cells on the January–November sample, fixed-UTC windows: home-matched Strong 55.9% (n=537), London+overlap 56.5% (n=504). Live sessions are DST-correct local hours, so those rates are the nearest evidence, not an exact label for this definition; the forward record split by tier decides.',
});

export function sessionTierFor(pairName, sessions) {
  const home = (pairName === 'GBP/USD' && sessionActive(sessions, 'london'))
    || (pairName === 'USD/JPY' && sessionActive(sessions, 'tokyo'));
  const overlap = sessionActive(sessions, 'london')
    && sessionActive(sessions, 'new-york');
  return home || overlap ? 'prime' : 'standard';
}

// The one persistently terrible cell in the session backtest: GBP/USD
// Strong while New York is active and London is not won 35.2% over the
// full sample (n=88), bad in both halves (33.3% train, 39.3% holdout).
// Those candidates are suppressed — explained in the verdict, never
// stored or counted — which keeps about 6.3 predictions a trading day
// instead of 6.7 and removes the cell instead of labelling it.
export const isSuppressedCell = (pairName, sessions) =>
  pairName === 'GBP/USD' && sessionActive(sessions, 'new-york')
    && !sessionActive(sessions, 'london');
