import fs from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

const cache = new Map();
let queue = Promise.resolve(), lastCall = 0;
const usageFile = fileURLToPath(new URL('./data/football-usage.json', import.meta.url));
export function footballConfigured() { return Boolean(process.env.API_FOOTBALL_KEY?.trim()); }

export function allowedMarkets(fixture, predictions) {
  const markets = [];
  const percent = value => {
    if (typeof value !== 'string' || !/^\d+(\.\d+)?%$/.test(value)) return null;
    const number = Number(value.slice(0, -1));
    return number >= 0 && number <= 100 ? number : null;
  };
  const add = (key, label, probability, category) => markets.push({ id: `${fixture.id}:api-football:${key}`, key, label, probability, category, source: 'API-Football' });
  const p = predictions?.percent;
  const draw = percent(p?.draw), home = percent(p?.home), away = percent(p?.away);
  if (draw !== null) add('draw', 'Full-time draw', draw, 'draw');
  if ([draw, home, away].every(n => n !== null) && Math.abs(draw + home + away - 100) <= 1) {
    add('home-draw', `${fixture.home} or draw`, Math.min(100, +(home + draw).toFixed(1)), 'double-chance');
    add('away-draw', `${fixture.away} or draw`, Math.min(100, +(away + draw).toFixed(1)), 'double-chance');
  }
  const total = String(predictions?.under_over || '').match(/^(Over|Under|\+|-)\s*(\d+(?:\.\d+)?)$/i);
  if (total) {
    const direction = ['over', '+'].includes(total[1].toLowerCase()) ? 'Over' : 'Under';
    // Provider does not give a probability for this recommendation.
    add('total', `${direction} ${total[2]} goals`, null, 'totals');
  }
  return markets;
}

export async function footballRequest(endpoint) {
  if (!footballConfigured()) throw new Error('API-Football requires API_FOOTBALL_KEY in the server environment.');
  if (!/^(predictions|fixtures(?:\/(?:events|lineups|statistics))?)\?(fixture|id)=\d+$/.test(endpoint)) throw new Error('Unsupported provider endpoint');
  const job = queue.then(async () => {
    const cached = cache.get(endpoint);
    if (cached && Date.now() - cached.time < 3600000) return cached;
    const day = new Date().toISOString().slice(0, 10);
    let usage = { day, calls: 0 };
    try { const saved = JSON.parse(await fs.readFile(usageFile, 'utf8')); if (saved.day === day) usage = saved; } catch(e) { if (e.code !== 'ENOENT') throw e; }
    if (usage.calls >= 100) throw new Error('Local API-Football daily request budget exhausted. Cached predictions remain available.');
    await new Promise(resolve => setTimeout(resolve, Math.max(0, 6100 - (Date.now() - lastCall))));
    usage.calls++;
    await fs.mkdir(fileURLToPath(new URL('./data/', import.meta.url)), { recursive: true });
    await fs.writeFile(`${usageFile}.tmp`, JSON.stringify(usage));
    await fs.rename(`${usageFile}.tmp`, usageFile);
    lastCall = Date.now();
    const response = await fetch(`https://v3.football.api-sports.io/${endpoint}`, {
      headers: { 'x-apisports-key': process.env.API_FOOTBALL_KEY.trim() }, signal: AbortSignal.timeout(12000),
    });
    if (!response.ok) throw new Error(`API-Football returned HTTP ${response.status}. Check plan access or quota.`);
    const payload = await response.json();
    if (payload.errors && Object.keys(payload.errors).length) throw new Error('API-Football rejected this request. Check your key, season access and remaining quota in its dashboard.');
    if (!Array.isArray(payload.response)) throw new Error('Unexpected API-Football response.');
    const result = { time: Date.now(), payload };
    cache.set(endpoint, result);
    return result;
  });
  queue = job.catch(() => {});
  return job;
}

export async function footballPrediction(fixture) {
  if (!/^\d+$/.test(String(fixture.footballId || ''))) return { markets: [], source: 'API-Football', reason: 'This fixture has no verified API-Football ID.' };
  const result = await footballRequest(`predictions?fixture=${fixture.footballId}`);
  const predictions = result.payload.response[0]?.predictions || null;
  const markets = allowedMarkets(fixture, predictions);
  return { markets, source: 'API-Football', generatedAt: new Date(result.time).toISOString(), method: markets.length ? 'API-Football provider forecasts. Double-chance probabilities sum mutually exclusive win and draw probabilities. Total-goal recommendations have no supplied probability.' : undefined, reason: markets.length ? undefined : 'No eligible predictions returned for this fixture; coverage depends on the provider and free-plan season access.' };
}
