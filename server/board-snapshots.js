// Persistent SportyBet boards. The live section must never be empty just
// because SportyBet rate-limits Vercel's shared IPs: every successful board
// is saved to the database, refreshed at most every 3-5 minutes, and served
// from the database (labelled with its age) whenever upstream fails.
// "2 days ago", never "3197 minutes ago".
export const ago = minutes => {
  const m = Math.max(0, Math.round(Number(minutes) || 0));
  if (m < 60) return `${m} minute${m === 1 ? '' : 's'} ago`;
  if (m < 1440) { const h = Math.round(m / 60); return `${h} hour${h === 1 ? '' : 's'} ago`; }
  const d = Math.round(m / 1440); return `${d} day${d === 1 ? '' : 's'} ago`;
};
const decode = value => typeof value === 'string' ? JSON.parse(value) : value;

export function createBoardSnapshots(pool) {
  let ready = null;
  const ensure = () => ready ??= pool.query(`CREATE TABLE IF NOT EXISTS board_snapshots (
    board_key VARCHAR(64) NOT NULL PRIMARY KEY,
    payload JSON NOT NULL,
    fetched_at DATETIME(3) NOT NULL
  ) ENGINE=InnoDB`).catch(error => {
    ready = null;
    console.warn('Board snapshots unavailable:', error.code || 'internal');
  });

  return {
    async save(key, board) {
      if (!board?.fixtures?.length) return; // never overwrite data with an empty board
      await ensure();
      await pool.execute(
        `INSERT INTO board_snapshots (board_key, payload, fetched_at) VALUES (?, ?, ?)
         ON DUPLICATE KEY UPDATE payload=VALUES(payload), fetched_at=VALUES(fetched_at)`,
        [key, JSON.stringify(board), new Date(board.fetchedAt || Date.now())]);
    },
    async load(key) {
      await ensure();
      const [rows] = await pool.execute(
        'SELECT payload, fetched_at FROM board_snapshots WHERE board_key=?', [key]);
      if (!rows.length) return null;
      const board = decode(rows[0].payload);
      const ageMinutes = Math.max(0, Math.round(
        (Date.now() - new Date(rows[0].fetched_at).getTime()) / 60000));
      return {
        ...board,
        snapshot: true,
        snapshotAgeMinutes: ageMinutes,
        errors: [...(board.errors || []),
          `SportyBet is rate-limiting us right now — showing the last saved board from ${ago(ageMinutes)}. It refreshes automatically.`],
      };
    },
    // Last resort before any snapshot exists: fixtures already stored in the
    // database for the day, so the section still shows real matches.
    async storedFixtures(date) {
      const [rows] = await pool.execute(
        `SELECT payload FROM fixtures
         WHERE DATE(kickoff) = ? ORDER BY kickoff LIMIT 200`, [date]).catch(() => [[]]);
      return rows.map(r => decode(r.payload)).filter(Boolean);
    },
  };
}
