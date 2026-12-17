import test from 'node:test';
import assert from 'node:assert/strict';
import { createBoardSnapshots } from './board-snapshots.js';

test('snapshots persist boards, never overwrite with empty, label age', async () => {
  const store = new Map();
  const pool = {
    async query() { return [[]]; },
    async execute(sql, args) {
      if (sql.startsWith('INSERT INTO board_snapshots')) {
        store.set(args[0], { payload: args[1], fetched_at: args[2] }); return [{ affectedRows: 1 }];
      }
      if (sql.includes('FROM board_snapshots')) {
        const row = store.get(args[0]); return [row ? [row] : []];
      }
      if (sql.includes('FROM fixtures')) return [[{ payload: JSON.stringify({ id: 'x', kickoff: '2026-12-17T18:00:00Z' }) }]];
      return [[]];
    },
  };
  const snapshots = createBoardSnapshots(pool);
  const board = { fixtures: [{ id: 'a', state: 'in' }], errors: [],
    fetchedAt: new Date(Date.now() - 5 * 60000).toISOString() };
  await snapshots.save('board:live', board);
  await snapshots.save('board:live', { fixtures: [], fetchedAt: new Date().toISOString() });
  const loaded = await snapshots.load('board:live');
  assert.equal(loaded.fixtures.length, 1);
  assert.equal(loaded.snapshot, true);
  assert.match(loaded.errors.at(-1), /5 minutes ago/);
  assert.equal(await snapshots.load('board:missing'), null);
  assert.equal((await snapshots.storedFixtures('2026-12-17')).length, 1);
});
