import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import request from 'supertest';
import { rankSingles, verifyBest, messageFor } from './auto-picks.js';
import { automationRouter, nextStake, runAccount } from './automation.js';
import { today } from './live-feed.js';

const stats = { settings: { openingBalance: 1000000, targetProfit: 50000, goalStyle: 'steady' },
  balance: 1000000, goal: { net: 0 }, monthly: { stakeUsed: 0, net: 0 }, lifetime: { pendingStake: 0 }, all: [] };
const now = Date.now();
const board = { fetchedAt: new Date(now).toISOString(), fixtures: [
  { id: 'a', home: 'A', away: 'B', state: 'pre', kickoff: new Date(now + 300000).toISOString() }] };
const market = (id, probability) => ({ id, probability, label: id });
const list = { a: { state: 'ready', markets: [market('low', 65), market('second', 75), market('first', 92),
  market('invalid', NaN), { ...market('closed', 99), settled: true }] } };
const slip = pick => ({ code: 'VERIFIED', expiresAt: now + 600000, selections: [{ id: pick.id, odds: 1.2 }] });

test('ranks eligible singles, bounds freshness, and only retries unavailable markets', async () => {
  const picks = rankSingles(board, list, 'prematch', now);
  assert.deepEqual(picks.map(p => p.id), ['first','second']);
  assert.deepEqual(rankSingles(board, list, 'prematch', now + 61000), []);
  const booking = { async book([pick]) {
    if (pick.id === 'first') throw Object.assign(new Error(), { status: 422 });
    return slip(pick);
  } };
  const result = await verifyBest(picks, booking, () => true, () => now);
  assert.equal(result.selection.id, 'second');
  assert.equal(result.expires, now + 300000);
  assert.equal(await verifyBest(picks, booking, () => false), null);
  assert.match(messageFor({ ...result, expires_at: result.expires, stake: 1525 }), /VERIFIED\nSuggested stake: ₦15\.25/);
  await assert.rejects(verifyBest(picks, { book: () => { throw Error('outage'); } }, () => true), /outage/);
});

test('stake respects outstanding suggestions, history, loss and stake limits, expiry and target', () => {
  assert.equal(nextStake(stats, []), 5000);
  assert.equal(nextStake({ ...stats, recentSettledStakes: [1500, 3000, 2000] }, []), 2000);
  const limited = { ...stats, settings: { ...stats.settings, monthlyStakeBudget: 6000, maxStake: 3500 } };
  assert.equal(nextStake(limited, [{ stake: 4000, code: 'A' }]), 2000);
  assert.equal(nextStake({ ...limited, all: [{ bookingCode: 'A' }] }, [{ stake: 4000, code: 'A' }]), 3500);
  assert.equal(nextStake({ ...stats, settings: { ...stats.settings, monthlyLossLimit: 3000 }, lifetime: { pendingStake: 2800 } }, []), 0);
  assert.equal(nextStake({ ...stats, goalExpired: true }, []), 0);
  assert.equal(nextStake({ ...stats, goal: { net: 50000 } }, []), 0);
});

test('settings use the authenticated account and phone edits do not enable scans', async () => {
  const writes = [];
  const pool = { async execute(sql, args) {
    if (sql.startsWith('INSERT')) writes.push(args);
    else assert.deepEqual(args, ['owner']);
    return [[]];
  }};
  const app = express();
  app.use(express.json(), (req, res, next) => { req.account = 'owner'; next(); }, automationRouter({ pool, scheduled: false }));
  await request(app).put('/').send({ account: 'someone', phone: '+234 800 000 0000' }).expect(200);
  assert.deepEqual(writes, [['owner', '+2348000000000']]);
  await request(app).put('/').send({ phone: 'invalid' }).expect(400);
  await request(app).put('/').send({ enabled: true }).expect(409);
  await request(app).put('/').send({ enabled: false }).expect(200);
  assert.deepEqual(writes[1], ['owner', false]);
});

test('one verified code per account and day, disabled accounts never book', async () => {
  let enabled = false, calls = 0;
  const rows = [];
  const db = { async execute(sql, args) {
    if (sql.startsWith('SELECT DATE')) return [rows];
    if (sql.startsWith('SELECT 1')) return [enabled ? [{}] : []];
    if (sql.startsWith('INSERT')) {
      assert.deepEqual(args.slice(-2), ['owner', 1]);
      assert.match(sql, /revision=\? AND enabled=1/);
      const [day, kind, code, stake, selection, expires_at] = args;
      rows.push({ day, kind, code, stake, selection, expires_at });
      return [{ affectedRows: 1 }];
    }
    assert.ok(sql.startsWith('UPDATE'));
  }};
  const booking = { daily: async () => board, live: async () => ({ ...board, fixtures: [] }),
    book: async ([pick]) => { calls++; return slip(pick); } };
  const scan = () => runAccount({ db, booking, overview: async () => stats, predictions: { list: async () => list } },
    { account_id: 'owner', revision: 1 });
  await scan();
  assert.equal(calls, 0);
  enabled = true;
  await scan();
  await scan();
  assert.equal(calls, 1);
  assert.equal(rows[0].day, today());
  assert.equal(rows[0].code, 'VERIFIED');
  assert.equal(rows[0].stake, 5000);
});
