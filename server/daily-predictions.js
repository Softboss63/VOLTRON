import { soccerPrediction } from './soccer-model.js';
import { basketballPrediction } from './basketball-model.js';

export const eligible = f => f.state === 'pre' && Date.parse(f.kickoff) > Date.now();
export function analyze(fixture, games) {
  const prediction = (fixture.sport === 'soccer' ? soccerPrediction : basketballPrediction)(fixture, games, { allowLowHistory: true });
  prediction.generatedAt = new Date().toISOString();
  prediction.fixture = { id: fixture.id, home: fixture.home, away: fixture.away, sport: fixture.sport, kickoff: fixture.kickoff };
  prediction.recommendations = prediction.markets.filter(m => m.probability >= 70).sort((a, b) => b.probability - a.probability).slice(0, 3);
  prediction.state = prediction.markets.length ? 'ready' : 'abstained';
  prediction.reason = prediction.markets.length ? (prediction.recommendations.length ? null : 'No available market reaches the 70% model-estimate threshold.')
    : prediction.warnings.find(w => w.startsWith('Abstained:')) || 'Insufficient historical evidence.';
  prediction.warnings.push('History uses the two teams and up to four opponents from the current season; the league sample is incomplete.');
  return prediction;
}

export function createDailyPredictions({ feed, store, predict = analyze }) {
  const jobs = new Map();
  let queue = Promise.resolve();
  function start(date, fixtures) {
    const existing = jobs.get(date);
    if (existing && ['queued', 'running'].includes(existing.state)) return existing;
    const job = { date, state: 'queued', total: fixtures.length, processed: 0, saved: 0, skipped: 0, failed: 0, errors: {}, current: null };
    jobs.set(date, job);
    // Serialize dates as well as provider calls to bound CPU and network load.
    queue = queue.catch(() => {}).then(async () => {
      job.state = 'running';
      try {
        const saved = await store.list(date);
        await store.fixtures(fixtures);
        const ordered = [...fixtures].sort((a, b) => Number(eligible(b)) - Number(eligible(a)) || Date.parse(a.kickoff) - Date.parse(b.kickoff));
        for (const f of ordered) {
          job.current = `${f.home} vs ${f.away}`;
          try {
            if (saved[f.id] && (saved[f.id].state !== 'abstained' || !eligible(f))) { job.saved++; continue; }
            if (!eligible(f)) { job.skipped++; continue; }
            if (f.neutralSite) throw new Error('Neutral venue: this home/away model does not apply.');
            let games = [], historyError;
            try { games = f.provider === 'sportybet' ? [] : await feed.history(f); }
            catch (error) { historyError = error.message; }
            await store.history(games);
            if (!eligible(f)) { job.skipped++; continue; }
            const prediction = await predict(f, games);
            if (historyError) prediction.warnings.push(`Historical feed unavailable: ${historyError}. Using the labeled low-history baseline.`);
            // Long computation must not publish a fresh prediction after kickoff.
            if (!eligible(f)) { job.skipped++; continue; }
            await store.save(date, f, prediction);
            job.saved++;
          } catch (error) { job.failed++; job.errors[f.id] = 'Analysis unavailable. Retry later.'; }
          finally { job.processed++; await new Promise(resolve => setImmediate(resolve)); }
        }
        job.state = job.failed ? 'partial' : 'complete';
      } catch { job.state = 'failed'; job.error = 'Daily analysis unavailable. Retry later.'; }
      finally { job.current = null; job.finishedAt = new Date().toISOString(); }
    });
    if (jobs.size > 32) {
      const old = [...jobs].find(([, j]) => !['queued', 'running'].includes(j.state));
      if (old) jobs.delete(old[0]);
    }
    return job;
  }
  return { start, status: date => jobs.get(date) || { date, state: 'idle', total: 0, processed: 0 }, wait: () => queue };
}
