const decode = value => typeof value === 'string' ? JSON.parse(value) : value;
export const MODEL_VERSION = 'daily-v1';
export function createPredictionStore(pool) {
  return {
    async live(id) {
      const [rows] = await pool.execute('SELECT payload FROM live_predictions WHERE fixture_id = ?', [id]);
      return rows.length ? decode(rows[0].payload) : null;
    },
    async saveLive(fixtureId, result) {
      await pool.execute('INSERT INTO live_predictions (fixture_id, snapshot_at, payload) VALUES (?, ?, ?) ON DUPLICATE KEY UPDATE payload = IF(VALUES(snapshot_at) >= snapshot_at, VALUES(payload), payload), snapshot_at = GREATEST(snapshot_at, VALUES(snapshot_at))',
        [fixtureId, new Date(result.snapshot.fetchedAt), JSON.stringify({ snapshot: result.snapshot, prediction: result.prediction })]);
    },
    async list(date) {
      const [rows] = await pool.execute('SELECT fixture_id, payload FROM daily_predictions WHERE prediction_date = ? AND model_version = ?', [date, MODEL_VERSION]);
      return Object.fromEntries(rows.map(r => [r.fixture_id, decode(r.payload)]));
    },
    async save(date, fixture, prediction) {
      // Preserve forecasts; upgrade only abstentions while the job still permits pre-match analysis.
      await pool.execute('INSERT INTO daily_predictions (prediction_date, fixture_id, model_version, payload) VALUES (?, ?, ?, ?) ON DUPLICATE KEY UPDATE payload = IF(JSON_UNQUOTE(JSON_EXTRACT(payload, "$.state")) = "abstained", VALUES(payload), payload)',
        [date, fixture.id, MODEL_VERSION, JSON.stringify(prediction)]);
    },
    async fixtures(rows) {
      for (const row of rows) await pool.execute('INSERT INTO fixtures (provider, provider_id, sport, kickoff, payload) VALUES (?, ?, ?, ?, ?) ON DUPLICATE KEY UPDATE kickoff = VALUES(kickoff), payload = VALUES(payload), fetched_at = CURRENT_TIMESTAMP',
        [row.provider || 'espn', row.providerId, row.sport, new Date(row.kickoff), JSON.stringify(row)]);
    },
    async history(rows) {
      for (const row of rows) await pool.execute('INSERT INTO historical_games (provider, provider_id, league_id, sport, kickoff, payload) VALUES (?, ?, ?, ?, ?, ?) ON DUPLICATE KEY UPDATE payload = VALUES(payload), fetched_at = CURRENT_TIMESTAMP',
        ['espn', row.providerId, row.leagueId, row.sport, new Date(row.kickoff), JSON.stringify(row)]);
    },
  };
}
