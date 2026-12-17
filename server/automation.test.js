import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import request from 'supertest';
import { rankSingles, rankLegs, selectLegs, marketOption, verifyBest, verifyAcca, messageFor } from './auto-picks.js';
import { automationRouter, nextStake, runAccount } from './automation.js';
import { today } from './live-feed.js';

const stats = { settings: { openingBalance: 1000000, targetProfit: 50000, goalStyle: 'steady' },
  balance: 1000000, goal: { net: 0 }, monthly: { stakeUsed: 0, net: 0 }, lifetime: { pendingStake: 0 }, all: [] };
const now = Date.now();

// Single-fixture board used by legacy single-pick tests.
const board = { fetchedAt: new Date(now).toISOString(), fixtures: [
  { id: 'a', home: 'A', away: 'B', state: 'pre', kickoff: new Date(now + 300000).toISOString() }] };
const market = (id, probability) => ({ id, probability, label: id });
const list = { a: { state: 'ready', markets: [market('low', 65), market('second', 75), market('first', 92),
  market('invalid', NaN), { ...market('closed', 99), settled: true }] } };
const slip = pick => ({ code: 'VERIFIED', expiresAt: now + 600000, selections: [{ id: pick.id, odds: 1.2 }] });

// 5-fixture board + predictions for acca tests.
const fixtureIds = ['f1','f2','f3','f4','f5','f6'];
const accaBoard = {
  fetchedAt: new Date(now).toISOString(),
  fixtures: fixtureIds.map(id => ({
    id, home: id + '_home', away: id + '_away', state: 'pre',
    kickoff: new Date(now + 300000).toISOString(),
  })),
};
const accaList = Object.fromEntries(fixtureIds.map(id => [id, {
  state: 'ready',
  markets: [{ id: id + ':home_win', probability: 80, label: id + ' home win' }],
}]));
const accaSlip = picks => ({
  code: 'ACCA01', expiresAt: now + 600000,
  selections: picks.map((p, i) => ({ id: p.id, odds: 1.5 + i * 0.1 })),
});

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
  assert.match(messageFor({ selections: [result.selection], code: result.code, expires_at: result.expires, stake: 1525 }), /ACCA|acca|leg/i);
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

test('selectLegs picks best leg per fixture, respects minLegs, deduplicates booked fixtures and options', () => {
  const legs = fixtureIds.map(id => ({
    id: id + ':home_win', fixtureId: id, probability: 80, label: id + ' home', kind: 'prematch',
    home: id + 'h', away: id + 'a', kickoff: new Date(now + 300000).toISOString(),
  }));
  // No prior bookings: returns 5 legs (capped at maxLegs=5), satisfies minLegs=5
  const result = selectLegs(legs, new Set(), new Set());
  assert.equal(result.length, 5);

  // Booking f1's fixture blocks it
  const noF1 = selectLegs(legs, new Set(['f1']), new Set());
  assert.ok(!noF1.some(l => l.fixtureId === 'f1'));

  // Booking the exact id of f1's pick blocks it too
  const noF1byId = selectLegs(legs, new Set(), new Set(['f1:home_win']));
  assert.ok(!noF1byId.some(l => l.id === 'f1:home_win'));
  // Other fixtures with home_win are NOT blocked (different fixture)
  assert.ok(noF1byId.some(l => l.id === 'f2:home_win'));

  // With only 4 available fixtures, returns [] because minLegs=5 not met
  const tooFew = selectLegs(legs.slice(0, 4), new Set(), new Set());
  assert.equal(tooFew.length, 0);
});

test('verifyAcca builds a 5-leg acca, drops a 422 leg and re-tries', async () => {
  const legs = rankLegs(accaBoard, accaList, 'prematch', now);
  let calls = 0;
  const booking = {
    async book(picks) {
      calls++;
      // Always reject any slip containing f1 (single-leg probe or multi-leg).
      if (picks.some(p => p.fixtureId === 'f1')) {
        throw Object.assign(new Error('f1 unavailable'), { status: 422 });
      }
      return accaSlip(picks);
    },
  };
  const result = await verifyAcca(legs, booking, () => true, new Set(), new Set(), { now: () => now });
  assert.ok(result, 'should return a result');
  assert.ok(result.selections.length >= 5, 'at least 5 legs');
  assert.ok(!result.selections.some(s => s.fixtureId === 'f1'), 'f1 was rejected and dropped');
});

test('verifyAcca returns null when fewer than 5 legs available after rejections', async () => {
  // Only 3 fixtures available.
  const smallBoard = {
    fetchedAt: new Date(now).toISOString(),
    fixtures: ['p','q','r'].map(id => ({
      id, home: id + 'h', away: id + 'a', state: 'pre',
      kickoff: new Date(now + 300000).toISOString(),
    })),
  };
  const smallList = Object.fromEntries(['p','q','r'].map(id => [id, {
    state: 'ready', markets: [{ id: id + ':home_win', probability: 80, label: id + ' win' }],
  }]));
  const legs = rankLegs(smallBoard, smallList, 'prematch', now);
  const result = await verifyAcca(legs, { book: async () => { throw assert.fail('should not reach book'); } },
    () => true, new Set(), new Set(), { now: () => now });
  assert.equal(result, null);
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
      // Store as the DB would: selection is a JSON string.
      rows.push({ day, kind, code, stake, selection, expires_at });
      return [{ affectedRows: 1 }];
    }
    assert.ok(sql.startsWith('UPDATE'));
  }};
  const booking = {
    daily: async () => accaBoard, live: async () => ({ ...accaBoard, fixtures: [] }),
    book: async (picks) => { calls++; return accaSlip(picks); },
  };
  const scan = () => runAccount({ db, booking, overview: async () => stats, predictions: { list: async () => accaList } },
    { account_id: 'owner', revision: 1 });

  // disabled: no bookings
  await scan();
  assert.equal(calls, 0);

  // enabled: first scan books an acca
  enabled = true;
  await scan();
  assert.ok(calls >= 1);
  assert.equal(rows[0].day, today());
  assert.equal(rows[0].code, 'ACCA01');
  const parsed = JSON.parse(rows[0].selection);
  assert.ok(Array.isArray(parsed) && parsed.length >= 5);

  // second scan: all fixtures already booked, no new acca
  await scan();
  assert.equal(rows.length, 1);
});

test('multiple distinct accas can be booked when new fixtures become available', async () => {
  let enabled = true, callCount = 0;
  const rows = [];
  // 10 fixtures available — first acca uses f0-f4, second scan finds f5-f9.
  const tenIds = Array.from({ length: 10 }, (_, i) => 'g' + i);
  const tenBoard = {
    fetchedAt: new Date(now).toISOString(),
    fixtures: tenIds.map(id => ({
      id, home: id + 'h', away: id + 'a', state: 'pre',
      kickoff: new Date(now + 300000).toISOString(),
    })),
  };
  const tenList = Object.fromEntries(tenIds.map(id => [id, {
    state: 'ready', markets: [{ id: id + ':home_win', probability: 80, label: id + ' win' }],
  }]));
  let codeIdx = 0;
  const db = { async execute(sql, args) {
    if (sql.startsWith('SELECT DATE')) return [rows];
    if (sql.startsWith('SELECT 1')) return [enabled ? [{}] : []];
    if (sql.startsWith('INSERT')) {
      const [day, kind, code, stake, selection, expires_at] = args;
      rows.push({ day, kind, code, stake, selection, expires_at });
      return [{ affectedRows: 1 }];
    }
    assert.ok(sql.startsWith('UPDATE'));
  }};
  const booking = {
    daily: async () => tenBoard, live: async () => ({ ...tenBoard, fixtures: [] }),
    book: async (picks) => { callCount++; return { code: 'TKT' + (++codeIdx), expiresAt: now + 600000, selections: picks.map((p, i) => ({ id: p.id, odds: 1.5 + i * 0.1 })) }; },
  };
  const scan = () => runAccount({ db, booking, overview: async () => stats, predictions: { list: async () => tenList } },
    { account_id: 'owner3', revision: 1 });

  await scan(); // books first acca (5 legs from g0-g9)
  assert.equal(rows.length, 1);
  const firstLegs = JSON.parse(rows[0].selection);
  assert.ok(firstLegs.length >= 5);

  await scan(); // books second acca from remaining fixtures
  assert.equal(rows.length, 2);
  // The two accas must share no fixture IDs.
  const first = new Set(firstLegs.map(s => s.fixtureId));
  const secondLegs = JSON.parse(rows[1].selection);
  for (const s of secondLegs) assert.ok(!first.has(s.fixtureId), 'fixture ' + s.fixtureId + ' appears in both accas');
});
