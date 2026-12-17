import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import request from 'supertest';
import { rankSingles, rankLegs, selectLegs, marketOption, verifyBest, verifyAcca, messageFor, isMixedTicket } from './auto-picks.js';
import { automationRouter, nextStake, runAccount, settlePendingBookings } from './automation.js';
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
  markets: [{ id: id + ':double_chance_1x', probability: 80, label: id + ' home or draw' }],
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
  // Automation can be enabled without a background worker: scans run on read.
  await request(app).put('/').send({ enabled: true }).expect(200);
  await request(app).put('/').send({ enabled: false }).expect(200);
  assert.deepEqual(writes[1], ['owner', true]);
  assert.deepEqual(writes[2], ['owner', false]);
  // Per-user staking mode + kill switch; auto placement stays disabled.
  await request(app).put('/').send({ stakeMode: 'confirm' }).expect(200);
  assert.deepEqual(writes[3], ['owner', 'confirm']);
  await request(app).put('/').send({ stakeMode: 'auto' }).expect(409);
  await request(app).put('/').send({ killSwitch: true }).expect(200);
});

test('selectLegs picks best leg per fixture, respects minLegs, deduplicates booked fixtures and options', () => {
  const legs = fixtureIds.map(id => ({
    id: id + ':double_chance_1x', fixtureId: id, probability: 80, label: id + ' home or draw', kind: 'prematch',
    home: id + 'h', away: id + 'a', kickoff: new Date(now + 300000).toISOString(),
  }));
  // No prior bookings: returns 5 legs (capped at maxLegs=5), satisfies minLegs=5
  const result = selectLegs(legs, new Set(), new Set());
  assert.equal(result.length, 5);

  // Booking f1's fixture blocks it
  const noF1 = selectLegs(legs, new Set(['f1']), new Set());
  assert.ok(!noF1.some(l => l.fixtureId === 'f1'));

  // Booking the exact id of f1's pick blocks it too
  const noF1byId = selectLegs(legs, new Set(), new Set(['f1:double_chance_1x']));
  assert.ok(!noF1byId.some(l => l.id === 'f1:double_chance_1x'));
  // Other fixtures with the same market are NOT blocked (different fixture)
  assert.ok(noF1byId.some(l => l.id === 'f2:double_chance_1x'));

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
    state: 'ready', markets: [{ id: id + ':double_chance_1x', probability: 80, label: id + ' home or draw' }],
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
    state: 'ready', markets: [{ id: id + ':double_chance_1x', probability: 80, label: id + ' home or draw' }],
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

test('booking rules: no straight home/away win, other markets allowed', () => {
  const rulesBoard = { fetchedAt: new Date(now).toISOString(), fixtures: [
    { id: 'r1', home: 'R1H', away: 'R1A', state: 'pre', kickoff: new Date(now + 300000).toISOString(), sport: 'soccer' }] };
  const rulesList = { r1: { state: 'ready', markets: [
    { id: 'r1:home_win', probability: 90, label: 'Home win' },
    { id: 'r1:away_win', probability: 88, label: 'Away win' },
    { id: 'r1:draw', probability: 72, label: 'Full-time draw' },
    { id: 'r1:double_chance_1x', probability: 85, label: 'Home or draw' },
    { id: 'r1:over25', probability: 80, label: 'Over 2.5 goals' },
    { id: 'r1:btts_yes', probability: 78, label: 'Both teams to score — Yes' },
  ] } };
  const picks = rankLegs(rulesBoard, rulesList, 'prematch', now);
  assert.ok(!picks.some(p => /home_win|away_win/.test(p.id)), 'straight win markets excluded');
  assert.deepEqual(picks.map(p => p.id.split(':').at(-1)).sort(),
    ['btts_yes', 'double_chance_1x', 'draw', 'over25']);
});

test('booking rules: ticket adds games until combined odds reach 3.00', async () => {
  const legs = rankLegs(accaBoard, accaList, 'prematch', now);
  // Each leg at 1.20: 5 legs = 2.49 (< 3), 6 legs = 2.99 (< 3) — only 6 fixtures
  // exist, so this must fail closed rather than suggest a sub-3.00 ticket.
  const lowOdds = { book: async picks => ({ code: 'LOW', expiresAt: now + 600000,
    selections: picks.map(p => ({ id: p.id, odds: 1.2 })) }) };
  assert.equal(await verifyAcca(legs, lowOdds, () => true, new Set(), new Set(), { now: () => now }), null);
  // Each leg at 1.25: 5 legs = 3.05 (>= 3) — accepted as a multi-game ticket.
  const okOdds = { book: async picks => ({ code: 'OK3', expiresAt: now + 600000,
    selections: picks.map(p => ({ id: p.id, odds: 1.25 })) }) };
  const result = await verifyAcca(legs, okOdds, () => true, new Set(), new Set(), { now: () => now });
  assert.ok(result);
  assert.ok(result.selections.length >= 5, 'multiple games on one ticket');
  assert.ok(result.combinedOdds >= 3, 'combined odds at least 3.00');
  // Each leg at 1.22: 5 legs = 2.70, 6 legs = 3.30 — expands to 6 games.
  const expandOdds = { book: async picks => ({ code: 'EXP', expiresAt: now + 600000,
    selections: picks.map(p => ({ id: p.id, odds: 1.22 })) }) };
  const expanded = await verifyAcca(legs, expandOdds, () => true, new Set(), new Set(), { now: () => now });
  assert.ok(expanded);
  assert.equal(expanded.selections.length, 6);
  assert.ok(expanded.combinedOdds >= 3);
});


test('pending tickets settle automatically from SportyBet, failures stay pending', async () => {
  const updates = [];
  const db = { async execute(sql, args) {
    if (sql.startsWith('SELECT id')) {
      assert.match(sql, /result IS NULL/);
      assert.match(sql, /expires_at <= UTC_TIMESTAMP/);
      return [[
        { id: 1, account_id: 'owner', code: 'WONCODE', stake: 5000 },
        { id: 2, account_id: 'owner', code: 'LOSTCODE', stake: 5000 },
        { id: 3, account_id: 'owner', code: 'PENDCODE', stake: 5000 },
        { id: 4, account_id: 'owner', code: 'ERRCODE', stake: 5000 },
      ]];
    }
    updates.push(args);
    return [{ affectedRows: 1 }];
  } };
  const booking = { async check(code) {
    if (code === 'WONCODE') return { status: 'won' };
    if (code === 'LOSTCODE') return { status: 'lost' };
    if (code === 'ERRCODE') throw Object.assign(new Error('down'), { status: 502 });
    return { status: 'pending' };
  } };
  assert.equal(await settlePendingBookings(db, booking, { account: 'owner' }), 2);
  assert.deepEqual(updates, [['won', 1], ['lost', 2]]);
  // No check function configured: nothing settles, nothing throws.
  assert.equal(await settlePendingBookings(db, {}, {}), 0);
});


test('pre-match and live games are never mixed on the same ticket', async () => {
  const leg = (id, kind) => ({
    id: id + ':double_chance_1x', fixtureId: id, probability: 80, label: id,
    kind, home: id + 'h', away: id + 'a',
    kickoff: new Date(now + 3600000).toISOString(), observedAt: new Date(now).toISOString(),
  });
  const mixed = [leg('p1','prematch'), leg('l1','live'), leg('p2','prematch'),
    leg('l2','live'), leg('p3','prematch'), leg('p4','prematch'), leg('p5','prematch'), leg('l3','live')];
  const chosen = selectLegs(mixed, new Set(), new Set(), 5, 8);
  assert.equal(chosen.length, 5);
  assert.ok(chosen.every(p => p.kind === 'prematch'));
  assert.equal(isMixedTicket(chosen), false);
  assert.equal(isMixedTicket(mixed), true);
  // verifyAcca books only the locked kind even from a mixed pool.
  let bookedKinds = null;
  const booking = { book: async picks => {
    bookedKinds = picks.map(p => p.kind);
    return { code: 'PURE01', expiresAt: now + 3600000,
      selections: picks.map(p => ({ id: p.id, odds: 1.3 })) };
  } };
  const result = await verifyAcca(mixed, booking, () => true, new Set(), new Set(), { now: () => now });
  assert.ok(result);
  assert.ok(bookedKinds.every(kind => kind === 'prematch'));
});

test('3 settled losses trip the kill switch: no scans today, status says Voltron resumes tomorrow', async () => {
  const writes = [];
  const rows = [1, 2, 3].map(i => ({
    day: today(), kind: 'prematch', code: 'LOSS' + i, stake: 5000, selection: '[]',
    result: 'lost', settled_at: new Date(Date.now() - i * 60000).toISOString(),
    created_at: new Date(Date.now() - i * 3600000).toISOString(),
    expires_at: new Date(Date.now() - i * 1800000).toISOString(),
  }));
  const db = { async execute(sql, args) {
    if (sql.startsWith('SELECT DATE')) return [rows];
    writes.push({ sql, args });
    return [{ affectedRows: 1 }];
  } };
  const booking = {
    daily: async () => { throw assert.fail('scan must not run while the kill switch is on'); },
    live: async () => { throw assert.fail('scan must not run while the kill switch is on'); },
    book: async () => { throw assert.fail('nothing may book while the kill switch is on'); },
  };
  await runAccount({ db, booking, overview: async () => stats, predictions: { list: async () => accaList } },
    { account_id: 'owner', revision: 1, stake_mode: 'confirm', kill_switch: false, auto_kill_until: null });
  assert.ok(writes.some(w => w.sql.includes('auto_kill_until=?')), 'resume time stored');
  assert.ok(writes.some(w => w.sql.includes('auto_kill_switch_on') || w.args?.includes('auto_kill_switch_on')), 'trip audited');
  assert.ok(writes.some(w => String(w.args?.[0]).includes('resumes automatically tomorrow')), 'status explains resume');
  assert.ok(!writes.some(w => w.sql.startsWith('INSERT INTO automation_bookings')));
});
