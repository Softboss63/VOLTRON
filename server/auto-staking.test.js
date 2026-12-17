import test from 'node:test';
import assert from 'node:assert/strict';
import { evaluateAutoStake, attemptStateFor } from './auto-staking.js';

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
