import { normalizeLiveSummary } from './live-snapshot.js';
import { predictInPlay } from './inplay-model.js';
import { dayOf } from './live-feed.js';

export function createInPlayService({ store, fetcher = fetch, now = () => Date.now() }) {
  const cache = new Map(), pending = new Map(), clocks = new Map();
  let active = 0;
  const waiting = [];
  async function limited(work) {
    if (active >= 3) await new Promise(resolve => waiting.push(resolve));
    else active++;
    try { return await work(); }
    finally {
      const next = waiting.shift();
      if (next) next();
      else active--;
    }
  }
  async function get(fixture) {
    const cached = cache.get(fixture.id);
    if (cached && now() - Date.parse(cached.snapshot.fetchedAt) < 25000 && fixture.state === cached.snapshot.fixture.state) return cached;
    if (pending.has(fixture.id)) return pending.get(fixture.id);
    const work = limited(async () => {
      const path = `${fixture.sport}/${fixture.leagueSlug || 'all'}/summary?event=${encodeURIComponent(fixture.providerId)}`;
      const response = await fetcher(`https://site.api.espn.com/apis/site/v2/sports/${path}`, { signal: AbortSignal.timeout(15000) });
      if (!response.ok) throw new Error(`Live match details unavailable (ESPN HTTP ${response.status}).`);
      const snapshot = normalizeLiveSummary(await response.json(), fixture, new Date(now()).toISOString());
      if (fixture.state === 'post' && snapshot.fixture.state !== 'post') snapshot.fixture = { ...fixture };
      const current = snapshot.fixture;
      if (current.state !== 'pre') Object.assign(fixture, current);
      const signature = `${current.state}:${current.period}:${current.clock}:${current.homeScore}:${current.awayScore}`;
      const previous = clocks.get(fixture.id);
      const unchangedSince = previous?.signature === signature ? previous.since : now();
      clocks.set(fixture.id, { signature, since: unchangedSince });
      let prematch = null, storageError;
      try {
        if (current.state === 'in') prematch = (await store.list(dayOf(fixture.kickoff)))[fixture.id];
      }
      catch { storageError = 'MySQL unavailable: the saved pre-match baseline could not be loaded.'; }
      if (fixture.state === 'post' && current.state !== 'post') snapshot.fixture = { ...fixture };
      const stalled = current.state === 'in' && now() - unchangedSince > 120000 && !/^HT$|half.?time/i.test(current.status);
      const prediction = stalled
        ? { kind: 'in-play', state: 'unavailable', markets: [], scenarios: [], factors: [], warnings: [],
          snapshotAt: snapshot.fetchedAt, validation: 'uncalibrated',
          reason: 'The match clock has not advanced for over two minutes. Projection paused until the feed updates.' }
        : predictInPlay(snapshot, prematch, now());
      const result = { snapshot, prediction, storage: 'not saved', storageError };
      try { await store.saveLive(fixture.id, result); result.storage = 'MySQL'; }
      catch { result.storageError = 'Live analysis is visible, but the latest snapshot could not be saved to MySQL.'; }
      cache.set(fixture.id, result);
      if (cache.size > 300) { const key = cache.keys().next().value; cache.delete(key); clocks.delete(key); }
      return result;
    });
    pending.set(fixture.id, work);
    try { return await work; } finally { pending.delete(fixture.id); }
  }
  return { get };
}
