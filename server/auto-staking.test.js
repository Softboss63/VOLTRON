import test from 'node:test';
import assert from 'node:assert/strict';
import { evaluateAutoStake, attemptStateFor, automaticLossKill, nextLagosMidnight } from './auto-staking.js';

// Accounting overview as the Accounting page computes it (kobo).
const overview = {
  settings: {
    openingBalance: 10000000, // ₦100,000 bankroll
    targetProfit: 5000000,
    goalStyle: 'steady',
    maxStake: 200000,
    monthlyStakeBudget: 1000000,
    monthlyLossLimit: 500000,
    goalStart: '2026-12-01', goalEnd: null,
  },
  balance: 10000000,
  goal: { net: 0 },
  monthly: { stakeUsed: 0, net: 0 },
  lifetime: { pendingStake: 0 },
  recentSettledStakes: [],
  all: [],
};
const now = Date.now();
const base = {
  mode: 'confirm', killSwitch: false, overview, attemptsToday: [],
  consecutiveLosses: 0, combinedOdds: 3.4,
  expiresAt: new Date(now + 2 * 3600000).toISOString(), now,
};

test('auto-staking stake comes from accounting, capped at 1% of balance', () => {
  const result = evaluateAutoStake(base);
  assert.equal(result.allowed, true, JSON.stringify(result.checks.filter(c => !c.pass)));
  assert.ok(result.stake >= 1000);
  assert.ok(result.stake <= 100000, 'at most 1% of ₦100,000 balance');
  assert.equal(attemptStateFor('confirm', result), 'awaiting_confirmation');
  assert.equal(attemptStateFor('dry-run', result), 'dry_run');
});

test('auto-staking fails closed: kill switch, missing accounting limits, auto placement disabled', () => {
  assert.equal(evaluateAutoStake({ ...base, killSwitch: true }).allowed, false);
  const noLimits = { ...overview, settings: { ...overview.settings, monthlyStakeBudget: 0 } };
  assert.equal(evaluateAutoStake({ ...base, overview: noLimits }).allowed, false);
  const auto = evaluateAutoStake({ ...base, mode: 'auto', placementEnabled: false });
  assert.equal(auto.allowed, false);
  assert.ok(auto.checks.some(c => c.id === 'placement-enabled' && !c.pass));
  assert.equal(evaluateAutoStake({ ...base, mode: 'booking' }).allowed, false);
});

test('auto-staking limits: daily count, cooldown, loss stop, odds, expiry', () => {
  const attempt = { state: 'confirmed', stake: 50000, created_at: new Date(now - 3600000).toISOString() };
  assert.equal(evaluateAutoStake({ ...base, attemptsToday: [attempt] }).allowed, false, 'cooldown');
  const old = { ...attempt, created_at: new Date(now - 5 * 3600000).toISOString() };
  assert.equal(evaluateAutoStake({ ...base, attemptsToday: [old, old] }).allowed, false, 'daily count');
  assert.equal(evaluateAutoStake({ ...base, consecutiveLosses: 3 }).allowed, false);
  assert.equal(evaluateAutoStake({ ...base, combinedOdds: 2.9 }).allowed, false);
  assert.equal(evaluateAutoStake({ ...base, expiresAt: new Date(now + 60000).toISOString() }).allowed, false);
});

test('kill switch trips after 3 losses in a row and Voltron resumes the next day', () => {
  // 17 Dec 2026, 17:00 in Lagos (16:00 UTC).
  const day = Date.parse('2026-12-17T16:00:00Z');
  const at = (result, iso) => ({ result, settled_at: iso });
  const two = [at('lost', '2026-12-17T10:00:00Z'), at('lost', '2026-12-16T10:00:00Z')];
  assert.equal(automaticLossKill({ results: two, now: day }).active, false);
  // A win breaks the streak.
  assert.equal(automaticLossKill({ results: [at('won', '2026-12-17T12:00:00Z'), ...two,
    at('lost', '2026-12-15T10:00:00Z')], now: day }).consecutiveLosses, 0);

  const three = [at('lost', '2026-12-17T15:00:00Z'), ...two];
  const tripped = automaticLossKill({ results: three, now: day });
  assert.equal(tripped.active, true);
  assert.equal(tripped.triggered, true);
  // Next Lagos midnight: 18 Dec 00:00 WAT = 17 Dec 23:00 UTC.
  assert.equal(new Date(tripped.until).toISOString(), '2026-12-17T23:00:00.000Z');
  assert.equal(nextLagosMidnight(day), tripped.until);
  // Still on later that evening, even if an older pending ticket wins.
  assert.equal(automaticLossKill({ results: [at('won', '2026-12-17T18:00:00Z'), ...three],
    now: Date.parse('2026-12-17T20:00:00Z'), pausedUntil: tripped.until }).active, true);

  // The next day it releases by itself and the old losses cannot re-trip it.
  const nextDay = Date.parse('2026-12-18T07:00:00Z'); // 08:00 Lagos
  const resumed = automaticLossKill({ results: three, now: nextDay, pausedUntil: tripped.until });
  assert.equal(resumed.active, false);
  assert.equal(resumed.consecutiveLosses, 0);
  // One fresh loss is just a streak of one; three fresh losses trip it again.
  const fresh = [at('lost', '2026-12-18T06:00:00Z'), ...three];
  assert.equal(automaticLossKill({ results: fresh, now: nextDay, pausedUntil: tripped.until }).consecutiveLosses, 1);
  const again = automaticLossKill({ results: [at('lost', '2026-12-18T06:30:00Z'),
    at('lost', '2026-12-18T06:15:00Z'), ...fresh], now: nextDay, pausedUntil: tripped.until });
  assert.equal(again.active, true);
  assert.equal(new Date(again.until).toISOString(), '2026-12-18T23:00:00.000Z');
  // A streak that completed on an earlier day does not pause today.
  assert.equal(automaticLossKill({ results: three, now: nextDay }).active, false);
});
