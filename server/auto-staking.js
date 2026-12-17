import { suggestedUnit } from '../src/stake.js';

// Per-user automated staking, driven by each user's Accounting page:
// opening balance (bankroll), target profit, goal style/period, max stake,
// monthly stake budget and monthly loss limit. Stake sizing reuses the same
// journey unit the Accounting page shows, then strict auto-staking caps apply.
//
// Phase 0 compliance gate (checked 2026-12-17): SportyBet's terms prohibit
// automated betting software / robots interfering with the product, so real
// bet placement is NOT enabled. Modes stop at dry-run and confirm (owner
// approves, then places the stake themselves in SportyBet). Auto placement
// additionally requires AUTO_STAKE_ENABLED=true and a configured adapter,
// neither of which ships enabled.

export const STAKE_MODES = ['off', 'booking', 'dry-run', 'confirm', 'auto'];

export const AUTO_STAKE_LIMITS = Object.freeze({
  maxTicketsPerDay: 2,
  cooldownMs: 4 * 60 * 60 * 1000,
  maxStakeBankrollPct: 1,
  maxDailyExposurePct: 2,
  consecutiveLossStop: 3,
  minCombinedOdds: 3,
  minExpiryMs: 10 * 60 * 1000,
  minStakeKobo: 1000, // ₦10
});

export function autoPlacementEnabled(env = process.env) {
  return env.AUTO_STAKE_ENABLED === 'true';
}

// Automatic kill switch: 3 settled Voltron losses in a row pause Voltron
// for the rest of the Africa/Lagos day. It releases by itself at the next
// Lagos midnight, and the streak counter resets at that boundary, so a
// fresh run of 3 consecutive losses is needed to trip it again. The manual
// kill switch is separate and never releases automatically.
const lagosDay = value => new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Lagos' }).format(new Date(value));

export function nextLagosMidnight(now = Date.now()) {
  const [y, m, d] = lagosDay(now).split('-').map(Number);
  // Africa/Lagos is UTC+1 all year (no daylight saving).
  return Date.UTC(y, m - 1, d + 1, -1, 0, 0, 0);
}

const timeOf = value => {
  const time = value instanceof Date ? value.getTime() : typeof value === 'number' ? value : Date.parse(value);
  return Number.isFinite(time) ? time : null;
};

// results: settled Voltron bookings ({ result, settled_at|expires_at|created_at })
// pausedUntil: stored auto_kill_until, kept after expiry as the streak boundary.
// Returns { active, until, triggered, consecutiveLosses } where until is a
// timestamp to persist (or null when there is nothing to store).
export function automaticLossKill({ results = [], now = Date.now(), pausedUntil = null } = {}) {
  const stored = pausedUntil ? timeOf(pausedUntil) : null;
  if (stored && stored > now) {
    return { active: true, until: stored, triggered: false, consecutiveLosses: AUTO_STAKE_LIMITS.consecutiveLossStop };
  }
  const boundary = stored || 0;
  const settled = results
    .filter(r => ['won', 'lost'].includes(r?.result))
    .map(r => ({ result: r.result, at: timeOf(r.settled_at || r.settledAt || r.expires_at || r.created_at) }))
    .filter(r => r.at && r.at > boundary)
    .sort((a, b) => b.at - a.at);
  let streak = 0;
  for (const entry of settled) {
    if (entry.result !== 'lost') break;
    streak++;
  }
  if (streak < AUTO_STAKE_LIMITS.consecutiveLossStop) {
    return { active: false, until: stored, triggered: false, consecutiveLosses: streak };
  }
  const latest = settled[0].at;
  if (lagosDay(latest) < lagosDay(now)) {
    // The 3rd loss landed on an earlier day: that day's pause is already
    // served, so resume today with the boundary moved past those losses.
    return { active: false, until: nextLagosMidnight(latest), triggered: false, consecutiveLosses: 0 };
  }
  return { active: true, until: nextLagosMidnight(now), triggered: true, consecutiveLosses: streak };
}

// Evaluate one booked ticket for automated staking for one user.
// overview: accounting overview (settings, balance, monthly, goal, lifetime)
// attemptsToday: today's stake attempts for this user (any state that reserved)
// Returns { allowed, stake, checks } — stake in kobo, 0 when blocked.
export function evaluateAutoStake({
  mode = 'booking', killSwitch = false, overview, attemptsToday = [],
  consecutiveLosses = 0, combinedOdds = null, expiresAt = null,
  now = Date.now(), placementEnabled = false,
} = {}) {
  const checks = [];
  const check = (id, pass, detail) => { checks.push({ id, pass: Boolean(pass), detail }); return pass; };
  const s = overview?.settings || {};
  const balance = Number(overview?.balance) || 0;

  check('mode', ['dry-run', 'confirm', 'auto'].includes(mode),
    `Mode is ${mode}; staking pipeline runs in dry-run, confirm or auto.`);
  check('kill-switch', !killSwitch, killSwitch ? 'Kill switch is on.' : 'Kill switch is off.');
  if (mode === 'auto') {
    check('placement-enabled', placementEnabled,
      placementEnabled ? 'Auto placement is enabled.' :
        'Auto placement is disabled: SportyBet terms prohibit automated betting, so staking stops at confirm mode.');
  }
  check('accounting-bankroll', s.openingBalance > 0 && s.targetProfit > 0,
    'Accounting page needs an opening balance and target profit.');
  check('accounting-limits', s.monthlyStakeBudget > 0 && s.monthlyLossLimit > 0,
    'Accounting page needs a monthly stake budget and monthly loss limit.');
  check('goal', !overview?.goalExpired && !overview?.goalPending &&
    (overview?.goal?.net ?? 0) < (s.targetProfit || 0),
    'Goal period is active and target not yet reached.');
  check('balance', balance > 0, 'Accounting balance is above zero.');

  const reservedToday = attemptsToday
    .filter(a => ['dry_run', 'awaiting_confirmation', 'confirmed', 'placed', 'unknown'].includes(a.state))
    .reduce((sum, a) => sum + (Number(a.stake) || 0), 0);
  const reserved = attemptsToday
    .filter(a => ['awaiting_confirmation', 'confirmed', 'placed', 'unknown'].includes(a.state))
    .reduce((sum, a) => sum + (Number(a.stake) || 0), 0);

  const unit = overview ? suggestedUnit(overview, reserved) : 0;
  const bankrollCap = Math.floor(balance * AUTO_STAKE_LIMITS.maxStakeBankrollPct / 100);
  const stake = Math.min(unit || 0, bankrollCap || 0);
  check('stake-size', stake >= AUTO_STAKE_LIMITS.minStakeKobo,
    `Stake ₦${(stake / 100).toFixed(2)} from accounting unit, capped at 1% of balance.`);

  const dailyCap = Math.floor((s.openingBalance || 0) * AUTO_STAKE_LIMITS.maxDailyExposurePct / 100);
  check('daily-exposure', dailyCap > 0 && reservedToday + stake <= dailyCap,
    `Daily exposure cap ₦${(dailyCap / 100).toFixed(2)} (2% of opening balance).`);
  check('tickets-per-day', attemptsToday.length < AUTO_STAKE_LIMITS.maxTicketsPerDay,
    `At most ${AUTO_STAKE_LIMITS.maxTicketsPerDay} staked tickets per day.`);
  const lastAt = attemptsToday.reduce((max, a) =>
    Math.max(max, Date.parse(a.created_at || a.createdAt) || 0), 0);
  check('cooldown', !lastAt || now - lastAt >= AUTO_STAKE_LIMITS.cooldownMs,
    'At least 4 hours between stakes.');
  check('consecutive-losses', consecutiveLosses < AUTO_STAKE_LIMITS.consecutiveLossStop,
    `Kill switch trips after ${AUTO_STAKE_LIMITS.consecutiveLossStop} settled losses in a row; Voltron resumes the next day.`);
  check('combined-odds', Number.isFinite(combinedOdds) && combinedOdds >= AUTO_STAKE_LIMITS.minCombinedOdds,
    'Combined odds at least 3.00.');
  check('expiry', expiresAt && Date.parse(expiresAt) - now > AUTO_STAKE_LIMITS.minExpiryMs,
    'Ticket must not expire within 10 minutes.');

  const allowed = checks.every(c => c.pass);
  return { allowed, stake: allowed ? stake : 0, checks };
}

export function attemptStateFor(mode, evaluation) {
  if (!evaluation.allowed) return 'blocked';
  if (mode === 'dry-run') return 'dry_run';
  if (mode === 'confirm') return 'awaiting_confirmation';
  return 'blocked'; // auto placement never reaches here while disabled
}
