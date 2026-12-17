import test from 'node:test';
import assert from 'node:assert/strict';
import { runCycle, backoffMs } from './worker.js';

test('worker cycle saves boards and backs off on failure', async () => {
  const saved = [];
  const deps = {
    sportyBet: {
      live: async () => ({ fixtures: [{ id: 1 }], errors: [], fetchedAt: new Date().toISOString() }),
      daily: async () => ({ fixtures: [{ id: 2 }, { id: 3 }], errors: [], fetchedAt: new Date().toISOString() }),
    },
    snapshots: { save: async (key, board) => saved.push([key, board.fixtures.length]) },
    dry: false,
  };
  assert.equal((await runCycle({ ...deps, kind: 'live' })).fixtures, 1);
  assert.equal((await runCycle({ ...deps, kind: 'daily', date: '2026-12-17' })).fixtures, 2);
  assert.deepEqual(saved, [['board:live', 1], ['board:2026-12-17', 2]]);
  assert.equal(backoffMs(1), 120000);
  assert.equal(backoffMs(2), 240000);
  assert.ok(backoffMs(20) <= 30 * 60000);
});
