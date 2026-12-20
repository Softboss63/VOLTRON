import express from 'express';
import { waitUntil } from '@vercel/functions';
import { secureApp, apiError } from './security.js';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createLiveFeed, dayOf, today, validDate } from './live-feed.js';
import { createDatabasePool } from './database.js';
import { createPredictionStore } from './prediction-store.js';
import { createDailyPredictions, eligible } from './daily-predictions.js';
import { createInPlayService } from './inplay-service.js';
import { predictInPlay } from './inplay-model.js';
import { liveSnapshot } from './sporty-live.js';
import { createLiveEvidence } from './live-evidence.js';
import { accountingRouter } from './accounting.js';
import { telegramWebhookRouter, createBot } from './automation.js';
import { binaryRouter, binaryCycleRouter, ensureBinaryDayReset, latestBinaryAutomation } from './binary-trader.js';
import { authRouter, requireUser } from './auth.js';
import { bookableLiveMarkets, createSportyBetBooking, probeSportyBetAccess } from './sportybet.js';
import { rateLimit } from 'express-rate-limit';
import 'dotenv/config';
import { footballConfigured } from './football-provider.js';
import { widgetRouter } from './widgets.js';
import { isMixedTicket, pickKind } from './auto-picks.js';
import { cached, cacheGet, cacheSet, redisConfigured } from './cache.js';
import { createBoardSnapshots } from './board-snapshots.js';
import { gatedSportyBet, nextRefreshAt, SYNC_SECONDS, sportyBetAutomationEnabled } from './sportybet-sync.js';
import { bridgeFixtures, bridgeSelections, bridgeConfigured, mergeBridgeBoard } from './bridge.js';
import { dailySelections, syncOddspapi, loadOddspapiState, oddspapiStatus } from './oddspapi.js';
import { applySportyBetCodes, loadCodeState, syncSportyBetCodes } from './sportybet-codes.js';

const root = path.dirname(fileURLToPath(import.meta.url));
const app = express();
const serverless = process.env.VERCEL === '1';
if (serverless || process.env.RAILWAY_ENVIRONMENT) app.set('trust proxy', 1);
secureApp(app);
app.set('etag', 'strong');
app.use(express.json({ limit: '32kb' }));
const fixtures = new Map(), selections = new Map();
const feed = createLiveFeed();
const pool = createDatabasePool();
const snapshots = createBoardSnapshots(pool);
// Every SportyBet call in the app goes through the 10-minute gate.
const sportyBet = gatedSportyBet(createSportyBetBooking(), { snapshots });
app.use('/api/auth', authRouter(pool));
app.use('/api/telegram', telegramWebhookRouter(pool));
app.use('/api/widgets', widgetRouter(fixtures));
app.use('/api/accounting', requireUser(pool), accountingRouter(pool, { booking: sportyBet }));
// Public but claim-throttled (one real cycle per minute) so a
// scheduler/pinger can keep predictions flowing promptly; summary only.
app.use('/api/binary', binaryCycleRouter({ pool, telegram: createBot(pool) }));
app.use('/api/binary', requireUser(pool), binaryRouter({ pool, telegram: createBot(pool) }));
const predictionStore = createPredictionStore(pool);
const daily = createDailyPredictions({ feed, store: predictionStore });
const inplay = createInPlayService({ store: predictionStore });
const wrap = handler => (req, res, next) => Promise.resolve(handler(req, res)).catch(next);
const enrich = createLiveEvidence({ feed });
function requestDate(req) {
  const date = req.query.date || today();
  if (!validDate(date) || Math.abs(Date.parse(date) - Date.parse(today())) > 31 * 86400000) {
    const error = new Error('Choose a valid date within 31 days of today.'); error.status = 400; throw error;
  }
  return date;
}
const prematchCache = new Map();
function startDaily(date, rows) {
  const job = daily.start(date, rows);
  if (serverless) waitUntil(daily.wait());
  return job;
}
// Boards go through the shared cache (Redis when provisioned): one upstream
// SportyBet call per TTL across all instances, stale board on upstream
// failure instead of a 502. This is also what keeps us under SportyBet's
// rate limit.
async function loadSportyBoard(date) {
  const savedFresh = await snapshots.load('board:' + date).catch(() => null);
  if (savedFresh && savedFresh.snapshotAgeMinutes < 10) {
    const { snapshotAgeMinutes, ...board } = savedFresh;
    board.errors = (board.errors || []).filter(e => !/rate-limiting us/.test(e));
    for (const f of board.fixtures) if (fixtures.get(f.id)?.state !== 'in') fixtures.set(f.id, f);
    const job = daily.status(date);
    if (job.state === 'idle' || job.total !== board.fixtures.length
        || (job.finishedAt && Date.now() - Date.parse(job.finishedAt) > 300000)) startDaily(date, board.fixtures);
    return board;
  }
  let board;
  try {
    board = await sportyBet.daily(date);
  } catch (error) {
    board = await snapshots.load('board:' + date).catch(() => null);
    if (!board || board.snapshotAgeMinutes > 30) {
      const merged = mergeBridgeBoard(board, await bridgeFixtures(date));
      if (merged) return merged;
    }
    if (!board) {
      const stored = await snapshots.storedFixtures(date);
      // Never surface the upstream 429 as a page error: an honest empty
      // board with the reason beats a broken fixtures page.
      board = { date, fixtures: stored, snapshot: true,
        errors: [stored.length
          ? 'SportyBet is rate-limiting us right now — showing matches saved in the database.'
          : 'SportyBet is rate-limiting us and the free bridge has no fixtures for this date in its 12 competitions. Fixtures return automatically when either source responds.'],
        source: stored.length ? 'Saved SportyBet fixtures' : 'No fixtures available right now',
        fetchedAt: new Date().toISOString(), timezone: 'Africa/Lagos' };
    }
  }
  for (const f of board.fixtures) {
    if (fixtures.get(f.id)?.state !== 'in') fixtures.set(f.id, f);
  }
  const job = daily.status(date);
  if (job.state === 'idle' || job.total !== board.fixtures.length
      || (job.finishedAt && Date.now() - Date.parse(job.finishedAt) > 300000)) startDaily(date, board.fixtures);
  return board;
}
async function loadSportyLive() {
  // The feed worker (outside Vercel) keeps this snapshot fresh; serving it
  // means Vercel never calls SportyBet while the worker is healthy, which
  // is the permanent fix for the shared-IP rate limit.
  const savedFresh = await snapshots.load('board:live').catch(() => null);
  if (savedFresh && savedFresh.snapshotAgeMinutes < 10) {
    const { snapshotAgeMinutes, ...board } = savedFresh;
    board.errors = (board.errors || []).filter(e => !/rate-limiting us/.test(e));
    for (const f of board.fixtures) { f.observedAt = board.fetchedAt; fixtures.set(f.id, f); }
    return board;
  }
  try {
    const board = await sportyBet.live();
    for (const f of board.fixtures) {
      f.observedAt = board.fetchedAt;
      fixtures.set(f.id, f);
    }
    return board;
  } catch {
    // Never empty: last saved live board, else today's stored fixtures.
    const saved = await snapshots.load('board:live').catch(() => null);
    if (!saved || saved.snapshotAgeMinutes > 30) {
      const bridge = await bridgeFixtures(today());
      const merged = mergeBridgeBoard(saved, bridge, { live: true });
      if (merged) return merged;
      if (bridge?.fixtures.length && !saved) return bridge;
    }
    if (saved) {
      for (const f of saved.fixtures) { f.observedAt = saved.fetchedAt; fixtures.set(f.id, f); }
      return saved;
    }
    const stored = (await snapshots.storedFixtures(today()))
      // Matches that have kicked off are the live section's content even
      // when the feed is down; scores may lag until SportyBet lets us back in.
      .filter(f => Date.parse(f.kickoff) <= Date.now() + 3600000 && Date.parse(f.kickoff) >= Date.now() - 4 * 3600000)
      .map(f => Date.parse(f.kickoff) <= Date.now() ? { ...f, state: 'in' } : f);
    return { date: today(), fixtures: stored, snapshot: true,
      errors: [stored.length
        ? 'SportyBet is rate-limiting the live feed — showing today\'s saved matches until it clears. It refreshes every few minutes.'
        : 'Live feed rate-limited by SportyBet; retrying shortly.'],
      source: 'Saved SportyBet fixtures', fetchedAt: new Date().toISOString(), timezone: 'Africa/Lagos' };
  }
}
async function prematchForLive(date) {
  const cached = prematchCache.get(date);
  if (cached && Date.now() - cached.time < 30000) return cached.work;
  const work = predictionStore.list(date);
  prematchCache.set(date, { work, time: Date.now() });
  try { return await work; }
  catch (error) { prematchCache.delete(date); throw error; }
}
function register(predictions) {
  for (const [fixtureId, prediction] of Object.entries(predictions)) {
    const f = fixtures.get(fixtureId) || prediction.fixture;
    registerSelections(f, prediction.markets || [], { source: prediction.source, kind: 'prematch' });
  }
}
function registerSelections(f, markets, metadata) {
  for (const market of markets) {
    selections.set(market.id, { ...market, ...metadata, fixtureId: f.id,
      home: f.home, away: f.away, kickoff: f.kickoff, sport: f.sport });
  }
}
app.get('/api/health', wrap(async (_req, res) => {
  // Also runs the one-off, marker-guarded 2026-12-18 binary counting reset
  // exactly once in production; afterwards this only reads its marker.
  const binaryReset = await cached('health:db:binary-reset-2026-12-18',
    { ttlSeconds: 30, staleSeconds: 30 }, async () => {
      await pool.query('SELECT 1 FROM auth_users LIMIT 0');
      const { resetAtDb, ...view } = await ensureBinaryDayReset(pool);
      return view;
    });
  // Latest unattended binary cycle from the GitHub Actions sync, so
  // prediction flow can be verified without a login.
  const binaryAutomation = await cached('health:db:binary-automation',
    { ttlSeconds: 30, staleSeconds: 30 }, () => latestBinaryAutomation(pool))
    .catch(() => null);
  const oddspapi = await cached('health:db:oddspapi', { ttlSeconds: 30, staleSeconds: 30 },
    async () => oddspapiStatus(await loadOddspapiState(pool))).catch(() => null);
  res.json({ ok: true, database: 'connected', cache: redisConfigured() ? 'redis' : 'memory', sportyBetAutomationEnabled: sportyBetAutomationEnabled(), binaryReset, binaryAutomation, oddspapi });
}));
app.get('/api/providers', (_req, res) => res.json({ football: { name: 'API-Football', configured: footballConfigured() }, upcoming: 'SportyBet available fixtures', live: 'SportyBet in-play fixtures' }));
const withSync = board => ({ ...board, syncIntervalSeconds: SYNC_SECONDS,
  nextRefreshAt: nextRefreshAt(Date.parse(board.fetchedAt) || Date.now()) });
app.get('/api/fixtures', wrap(async (req, res) => {
  res.set('Cache-Control', 'public, max-age=60, s-maxage=120, stale-while-revalidate=600');
  res.json(withSync(await loadSportyBoard(requestDate(req))));
}));
app.get('/api/bridge', wrap(async (_req, res) => {
  res.set('Cache-Control', 'public, max-age=300, s-maxage=600');
  const configured = bridgeConfigured();
  // Slips read OddsPapi fixtures from the database when they're fresh; this
  // route never calls OddsPapi itself. The bridge stays as the labelled
  // fallback until the key lands and whenever stored data goes stale.
  const { selections: stored, oddspapi } = await dailySelections(pool,
    { bridge: configured.selections ? () => bridgeSelections() : null });
  // Verified SportyBet codes from the daily code sync when they're still
  // usable; otherwise the stored-pool selections plus the real reason.
  // This read never calls SportyBet, whatever it finds.
  const selections = applySportyBetCodes(await loadCodeState(pool).catch(() => ({})), stored);
  res.json({ configured: { ...configured, selections: configured.selections || Boolean(selections) },
    selections, oddspapi,
    note: selections?.codes?.status === 'live'
      ? 'Daily slips and odds-ladder tickets with real SportyBet booking codes, generated once a day and verified leg by leg. You review each ticket in SportyBet and place any bet yourself.'
      : 'Daily slips from stored OddsPapi fixtures, with the free licensed-API bridge as fallback. No usable SportyBet code right now — the reason travels with the selections.' });
}));
// The only route that spends OddsPapi quota, and it refuses to run more
// than once a day however often it's poked. Public like the binary cycle
// so a scheduler can drive it; the response carries counts, never the key.
app.get('/api/oddspapi/sync', rateLimit({ windowMs: 60000, limit: 6,
  message: { error: 'Too many sync attempts. Try again in a minute.' } }), wrap(async (_req, res) => {
  res.set('Cache-Control', 'no-store');
  res.json(await syncOddspapi(pool));
}));

// One cached SportyBet access probe (Franklin's order, 2026-12-20). The
// answer — success or 19411 — is cached in Redis for six hours, so this
// route can make at most one upstream call per window across every
// instance, however often it's poked. It reads fixtures only; no login,
// no booking, no bet. Automation stays off whatever this returns.
app.get('/api/sportybet/access', rateLimit({ windowMs: 60000, limit: 10,
  message: { error: 'Too many access checks. Try again in a minute.' } }), wrap(async (_req, res) => {
  res.set('Cache-Control', 'no-store');
  const cachedProbe = await cacheGet('sportybet:access-probe');
  if (cachedProbe) return res.json({ ...cachedProbe, cached: true });
  const probe = await probeSportyBetAccess();
  await cacheSet('sportybet:access-probe', probe, 6 * 3600);
  res.json({ ...probe, cached: false });
}));
// The only route that talks to SportyBet for booking codes. A TiDB claim
// shared across instances records every attempt: a 19411 or a success
// ends SportyBet calls for the Lagos day, and only a failure that wasn't
// a rate limit may be tried again, at least two hours later, four attempts
// at most. Refusals make zero upstream calls and say when the next attempt
// opens. Schedule it once a day, shortly after the OddsPapi sync. It
// reads fixtures and creates share codes only: no login, no bet placement,
// no staking, and SPORTYBET_AUTOMATION still governs the old boards/scans.
app.get('/api/sportybet/codes', rateLimit({ windowMs: 60000, limit: 6,
  message: { error: 'Too many code sync attempts. Try again in a minute.' } }), wrap(async (_req, res) => {
  res.set('Cache-Control', 'no-store');
  res.json(await syncSportyBetCodes(pool));
}));
app.get('/api/fixtures/live', wrap(async (_req, res) => {
  res.set('Cache-Control', 'public, max-age=60, s-maxage=120, stale-while-revalidate=600');
  res.json(withSync(await loadSportyLive()));
}));
async function liveFixture(id) {
  const current = fixtures.get(id);
  if (current?.state === 'in' && Date.now() - Date.parse(current.observedAt) < 30000) return current;
  if (!id.startsWith('sportybet:')) return current;
  return (await loadSportyLive()).fixtures.find(f => f.id === id);
}
app.get('/api/live/:id/odds', wrap(async (req, res) => {
  res.set('Cache-Control', 'no-store');
  const fixture = await liveFixture(req.params.id);
  if (fixture?.provider !== 'sportybet' || fixture.state !== 'in'
      || !(Date.now() - Date.parse(fixture.observedAt) < 90000)) {
    return res.status(409).json({ error: 'Refresh live fixtures for updated odds.' });
  }
  try {
    res.json({ prices: await sportyBet.liveOdds(fixture) });
  } catch (error) {
    console.warn('Live odds:', error.message);
    res.status(502).json({ error: 'SportyBet odds temporarily unavailable.' });
  }
}));
app.get('/api/live/:id', wrap(async (req, res) => {
  const fixture = await liveFixture(req.params.id);
  if (!fixture) return res.status(404).json({ error: 'Reload the fixture list before requesting live analysis.' });
  if (!['in', 'post'].includes(fixture.state)) return res.status(409).json({ error: 'This fixture is not in play. Use the upcoming-fixture analysis.' });
  if (fixture.provider === 'sportybet') {
    const snapshot = await enrich(liveSnapshot(fixture));
    let prematch = null, storageError;
    try { prematch = (await prematchForLive(dayOf(fixture.kickoff)))[fixture.id] || null; }
    catch { storageError = 'Saved pre-match baseline is unavailable; the live model will use generic scoring assumptions.'; }
    let prediction = predictInPlay(snapshot, prematch);
    if (prediction.state !== 'ready' && fixture.bookmakerOutcomes && Date.now() - Date.parse(snapshot.fetchedAt) < 90000) {
      prediction = { ...prediction, kind: 'bookmaker-fallback', state: 'ready', source: 'SportyBet live 1X2 market',
        outcomes: { home: fixture.bookmakerOutcomes.home, draw: fixture.bookmakerOutcomes.draw, away: fixture.bookmakerOutcomes.away },
        scenarios: [], markets: [], factors: [`Normalized from open SportyBet live odds: ${fixture.bookmakerOutcomes.odds.home || '—'} / ${fixture.bookmakerOutcomes.odds.draw || '—'} / ${fixture.bookmakerOutcomes.odds.away || '—'}.`],
        method: 'The regulation-time model could not interpret this live period/clock, so these probabilities are normalized implied probabilities from SportyBet’s current open 1X2 odds.',
        warnings: [...prediction.warnings, 'This is a bookmaker-odds estimate, not Voltron’s statistical live model. Odds may include market margin.'] };
    }
    const result = { snapshot, prediction, storage: 'not saved', storageError };
    try { await predictionStore.saveLive(fixture.id, result); result.storage = 'MySQL'; }
    catch { result.storageError = 'Live analysis is visible, but the snapshot could not be saved to MySQL.'; }
    const bookingMarkets = bookableLiveMarkets(fixture, prediction);
    registerSelections(fixture, bookingMarkets, { source: prediction.source, kind: 'live', snapshotAt: snapshot.fetchedAt });
    return res.json({ ...result, bookingMarkets });
  }
  const result = await inplay.get(fixture);
  const bookingMarkets = bookableLiveMarkets(result.snapshot.fixture, result.prediction);
  registerSelections(fixture, bookingMarkets, { source: result.prediction.source, kind: 'live', snapshotAt: result.snapshot.fetchedAt });
  res.json({ ...result, bookingMarkets });
}));
app.get('/api/daily', wrap(async (req, res) => {
  const date = requestDate(req);
  const board = await loadSportyBoard(date);
  const fixtureIds = new Set(board.fixtures.map(f => f.id));
  const predictions = Object.fromEntries(Object.entries(await predictionStore.list(date)).filter(([id]) => fixtureIds.has(id)));
  register(predictions);
  res.json({ date, predictions, job: daily.status(date), storage: 'MySQL' });
}));
app.post('/api/daily', wrap(async (req, res) => {
  const date = requestDate(req), board = await loadSportyBoard(date);
  res.status(202).json({ job: startDaily(date, board.fixtures) });
}));
app.get('/api/predictions/:id', wrap(async (req, res) => {
  const f = fixtures.get(req.params.id);
  if (!f) return res.status(404).json({ error: 'Reload fixtures first.' });
  const date = new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Lagos' }).format(new Date(f.kickoff));
  const predictions = await predictionStore.list(date);
  register(predictions);
  if (!predictions[f.id]) return res.status(409).json({ error: eligible(f) ? 'Daily analysis is still running or evidence is unavailable.' : 'No pre-match prediction was saved before kickoff.' });
  res.json(predictions[f.id]);
}));
// Collect each new Lagos day while the API is running, even without a browser.
const collectToday = () => loadSportyBoard(today()).catch(error => console.error('Daily feed:', error.message));
if (!serverless) {
  collectToday();
  setInterval(collectToday, 60000).unref();
}
// Separate browser slips; serialized atomic writes prevent concurrent updates losing picks.
const file = path.join(root, 'data', 'slips.json');
let storageQueue = Promise.resolve();
async function store(id, operation, write = false) {
  if (process.env.NODE_ENV === 'production') {
    const connection = await pool.getConnection();
    try {
      if (write) {
        await connection.beginTransaction();
        await connection.execute("INSERT INTO slips (id, payload) VALUES (?, '[]') ON DUPLICATE KEY UPDATE id = id", [id]);
      }
      const [rows] = await connection.execute('SELECT payload FROM slips WHERE id = ?' + (write ? ' FOR UPDATE' : ''), [id]);
      const value = rows[0]?.payload ?? [];
      const data = { [id]: typeof value === 'string' ? JSON.parse(value) : value };
      const result = operation(data);
      if (write) {
        await connection.execute('UPDATE slips SET payload = ? WHERE id = ?', [JSON.stringify(data[id] || []), id]);
        await connection.commit();
      }
      return result;
    } catch (error) {
      if (write) await connection.rollback();
      throw error;
    } finally { connection.release(); }
  }
  const job = storageQueue.then(async () => {
    let data = {};
    try { data = JSON.parse(await fs.readFile(file, 'utf8')); } catch (e) { if (e.code !== 'ENOENT') throw e; }
    const result = operation(data);
    if (write) {
      await fs.mkdir(path.dirname(file), { recursive: true });
      await fs.writeFile(`${file}.tmp`, JSON.stringify(data));
      await fs.rename(`${file}.tmp`, file);
    }
    return result;
  });
  storageQueue = job.catch(() => {}); return job;
}
function identifySlip(req, res, next) {
  req.slip = req.user?.id;
  if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(req.slip || '')) {
    return res.status(400).json({ error: 'Invalid slip ID.' });
  }
  next();
}
const readPicks = slip => store(slip, data => data[slip] || []);
app.use('/api/picks', requireUser(pool), identifySlip);
app.get('/api/picks', wrap(async (req, res) => res.json({ picks: await readPicks(req.slip) })));
app.post('/api/picks', wrap(async (req, res) => {
  const id = req.body?.id;
  if (typeof id !== 'string' || id.length > 180) return res.status(400).json({ error: 'Invalid selection.' });
  // Requests can land on different instances. Recover only server-generated markets.
  if (serverless && id.includes(':live:')) {
    const live = await liveFixture(id.split(':live:')[0]);
    const saved = live && await predictionStore.live(live.id);
    if (!saved || Date.now() - Date.parse(saved.snapshot.fetchedAt) > 90000 ||
        ['homeScore', 'awayScore'].some(k => saved.snapshot.fixture[k] !== live[k])) {
      return res.status(409).json({ error: 'Refresh the live forecast before saving this pick.' });
    }
    selections.delete(id);
    registerSelections(live, bookableLiveMarkets(live, saved.prediction), {
      source: saved.prediction.source, kind: 'live', snapshotAt: saved.snapshot.fetchedAt,
    });
  } else if (serverless && !selections.has(id)) {
    const date = requestDate(req);
    await loadSportyBoard(date);
    register(await predictionStore.list(date));
  }
  const pick = selections.get(id);
  const fixture = pick && fixtures.get(pick.fixtureId);
  const available = fixture && (pick.kind === 'live' ? fixture.state === 'in' && Date.now() - Date.parse(pick.snapshotAt) <= 90000 : eligible(fixture));
  if (!available) return res.status(400).json({ error: 'Refresh the prediction before saving this pick.' });
  const picks = await store(req.slip, data => {
    const rows = (data[req.slip] || []).filter(p => p.fixtureId !== pick.fixtureId);
    if (rows.some(p => pickKind(p) !== pickKind(pick))) throw Object.assign(
      new Error('Pre-match and live games cannot be on the same ticket. Remove the other selections first.'), { status: 400 });
    if (rows.length >= 50) throw Object.assign(new Error('A slip can hold up to 50 selections.'), { status: 400 });
    return data[req.slip] = [...rows, pick];
  }, true);
  res.json({ picks });
}));
app.delete('/api/picks/:id', wrap(async (req, res) => {
  const picks = await store(req.slip, data => {
    const remaining = (data[req.slip] || []).filter(pick => pick.id !== req.params.id);
    if (remaining.length) data[req.slip] = remaining;
    else delete data[req.slip];
    return remaining;
  }, true);
  res.json({ picks });
}));
const bookingRequests = new Set();
const bookingLimit = rateLimit({ windowMs: 60000, limit: 10, message: { error: 'Too many booking requests. Try again in a minute.' } });
app.post('/api/slips', requireUser(pool), identifySlip, bookingLimit, wrap(async (req, res) => {
  const ids = req.body?.ids;
  if (!Array.isArray(ids) || ids.length < 1 || ids.length > 50 || !ids.every(id => typeof id === 'string')) {
    return res.status(400).json({ error: 'Choose 1 to 50 selections for your slip.' });
  }
  if (bookingRequests.has(req.slip)) return res.status(409).json({ error: 'This slip is already being booked.' });
  bookingRequests.add(req.slip);
  const matches = picks => picks.length === ids.length && picks.every((pick, i) => pick.id === ids[i]);
  try {
    const picks = await readPicks(req.slip);
    if (!matches(picks)) return res.status(409).json({ error: 'Your slip changed in another view. Refresh your selections first.' });
    if (isMixedTicket(picks)) return res.status(422).json({ error: 'Pre-match and live games cannot be on the same ticket. Keep only one type.' });
    const result = await sportyBet.book(picks);
    if (!matches(await readPicks(req.slip))) return res.status(409).json({ error: 'Your selections changed while the code was being created. Generate a code for the updated slip.' });
    res.json(result);
  } finally {
    bookingRequests.delete(req.slip);
  }
}));
app.use('/api', (_req, res) => res.status(404).json({ error: 'Unknown endpoint' }));
app.use(express.static(path.join(root, '..', 'dist'), { dotfiles: 'deny' }));
app.get('*', (_req, res) => res.sendFile(path.join(root, '..', 'dist', 'index.html')));
app.use(apiError);
const port = Number(process.env.PORT || 4000);
const host = process.env.HOST || (process.env.NODE_ENV === 'production' ? '0.0.0.0' : '127.0.0.1');
if (!serverless) app.listen(port, host, () => console.log(`Voltron API http://${host === '0.0.0.0' ? 'localhost' : host}:${port}`));
export default app;
