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

test('disabled accounts never book; fixture dedup prevents double-booking the same fixture', async () => {
  let enabled = false, calls = 0;
  const rows = [];
  const db = { async execute(sql, args) {
    if (sql.startsWith('SELECT DATE')) return [rows];
    if (sql.startsWith('SELECT 1')) return [enabled ? [{}] : []];
    if (sql.startsWith('INSERT')) {
      assert.deepEqual(args.slice(-2), ['owner', 1]);
      assert.match(sql, /revision=\? AND enabled=1/);
      const [day, kind, code, stake, selection, expires_at] = args;
      rows.push({ day, kind, code, stake, selection: JSON.parse(selection), expires_at });
      return [{ affectedRows: 1 }];
    }
    assert.ok(sql.startsWith('UPDATE'));
  }};
  const booking = { daily: async () => board, live: async () => ({ ...board, fixtures: [] }),
    book: async ([pick]) => { calls++; return slip(pick); } };
  const scan = () => runAccount({ db, booking, overview: async () => stats, predictions: { list: async () => list } },
    { account_id: 'owner', revision: 1 });

  // disabled: no bookings
  await scan();
  assert.equal(calls, 0);

  // enabled first scan: fixture 'a' booked as prematch
  enabled = true;
  await scan();
  assert.equal(calls, 1);
  assert.equal(rows[0].day, today());
  assert.equal(rows[0].code, 'VERIFIED');
  assert.equal(rows[0].stake, 5000);
  assert.equal(rows[0].kind, 'prematch');

  // second scan: fixture 'a' already in rows — dedup blocks re-booking, calls stays at 1
  await scan();
  assert.equal(calls, 1);
});

test('multiple fixtures can each receive a booking across scans', async () => {
  let enabled = true, calls = 0;
  const rows = [];
  const twoFixtures = { fetchedAt: new Date(Date.now()).toISOString(), fixtures: [
    { id: 'x', home: 'X', away: 'Y', state: 'pre', kickoff: new Date(Date.now() + 300000).toISOString() },
    { id: 'z', home: 'Z', away: 'W', state: 'pre', kickoff: new Date(Date.now() + 600000).toISOString() },
  ]};
  const twoList = {
    x: { state: 'ready', markets: [{ id: 'x:win', probability: 85, label: 'X win' }] },
    z: { state: 'ready', markets: [{ id: 'z:win', probability: 80, label: 'Z win' }] },
  };
  const slipFor = pick => ({ code: 'CODE' + pick.fixtureId.toUpperCase(), expiresAt: Date.now() + 600000, selections: [{ id: pick.id, odds: 1.5 }] });
  const db = { async execute(sql, args) {
    if (sql.startsWith('SELECT DATE')) return [rows];
    if (sql.startsWith('SELECT 1')) return [enabled ? [{}] : []];
    if (sql.startsWith('INSERT')) {
      const [day, kind, code, stake, selection, expires_at] = args;
      rows.push({ day, kind, code, stake, selection: JSON.parse(selection), expires_at });
      return [{ affectedRows: 1 }];
    }
    assert.ok(sql.startsWith('UPDATE'));
  }};
  const booking = { daily: async () => twoFixtures, live: async () => ({ ...twoFixtures, fixtures: [] }),
    book: async ([pick]) => { calls++; return slipFor(pick); } };
  const scan = () => runAccount({ db, booking, overview: async () => stats, predictions: { list: async () => twoList } },
    { account_id: 'owner2', revision: 1 });

  // First scan: books fixture x (highest probability 85%)
  await scan();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].selection.fixtureId, 'x');

  // Second scan: fixture x already booked, books fixture z
  await scan();
  assert.equal(rows.length, 2);
  assert.equal(rows[1].selection.fixtureId, 'z');

  // Third scan: both fixtures booked, no new bookings
  await scan();
  assert.equal(rows.length, 2);
});
