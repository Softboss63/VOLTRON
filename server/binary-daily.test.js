import test from 'node:test';
import assert from 'node:assert/strict';
import { buildDailyBreakdown, dailyTally, lagosDateKey } from './binary-daily.js';

test('daily tally defines profit factor at flat stake and 80 percent payout', () => {
  const t = dailyTally([
    { result: 'won' }, { result: 'won' }, { result: 'lost' }, { result: 'draw' }]);
  assert.deepEqual(t, { won: 2, lost: 1, draws: 1, n: 3, winRate: 66.7,
    grossProfitUnits: 1.6, grossLossUnits: 1, profitFactor: 1.6,
    netUnits: 0.6, units: 0.6 });
  assert.equal(dailyTally([{ result: 'won' }]).profitFactor, null);
  assert.equal(dailyTally([]).winRate, null);
});

test('daily breakdown uses Lagos settlement dates and separates every segment', () => {
  const crypto = [
    { result: 'won', setup: 'fade-1m-t1', shadow: 0, expires_at: '2026-12-22T23:30:00Z' },
    { result: 'lost', setup: 'fade-1m-t3', shadow: 0, expires_at: '2026-12-23T10:00:00Z' },
    { result: 'won', setup: 'fade-1m-t2', shadow: 1, expires_at: '2026-12-23T11:00:00Z' },
    { result: 'lost', setup: 'fade-1m-t1', shadow: 0, expires_at: '2026-12-20T10:00:00Z' },
  ];
  const forex = [
    { result: 'lost', setup: 'forex-fade-1m-t2', delivered: 0, rollover: 0, expires_at: '2026-12-23T12:00:00Z' },
    { result: 'won', setup: 'forex-fade-1m-t1', delivered: 1, rollover: 0, expires_at: '2026-12-29T08:16:00Z' },
    { result: 'won', setup: 'forex-fade-1m-t1', delivered: 1, rollover: 1, expires_at: '2026-12-29T22:16:00Z' },
  ];
  const daily = buildDailyBreakdown({ cryptoRows: crypto, forexRows: forex,
    nowMs: Date.parse('2026-12-29T16:13:00Z') });
  assert.equal(lagosDateKey(Date.parse('2026-12-22T23:30:00Z')), '2026-12-23');
  assert.equal(daily.days.length, 8);
  assert.equal(daily.days[0].date, '2026-12-22');
  assert.equal(daily.days.at(-1).date, '2026-12-29');
  const dec23 = daily.days.find(d => d.date === '2026-12-23');
  assert.equal(dec23.cryptoDelivered.won, 1);
  assert.equal(dec23.cryptoDelivered.lost, 1);
  assert.equal(dec23.cryptoShadow.won, 1);
  assert.equal(dec23.forexShadow.lost, 1);
  assert.equal(dec23.combinedDelivered.netUnits, -0.2);
  assert.equal(dec23.combinedDelivered.tiers.strong.won, 1);
  assert.equal(dec23.combinedDelivered.tiers.frequent.lost, 1);
  assert.equal(daily.totals.combinedDelivered.won, 2);
  assert.equal(daily.totals.combinedDelivered.lost, 1);
  assert.equal(daily.totals.forexDelivered.won, 1, 'rollover stays out');
  assert.equal(daily.reconciliation.cryptoDelivered.beforePeriod.lost, 1);
  assert.equal(daily.reconciliation.cryptoDelivered.allTime.lost, 2);
  assert.match(daily.definition, /gross profit units divided by gross loss units/);
  assert.doesNotMatch(JSON.stringify(daily), /session/i);
});
