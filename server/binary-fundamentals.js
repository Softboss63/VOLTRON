// Fundamental layer for the Binary Expert Trader (2026-12-20,
// docs/binary-fundamentals.md). Franklin asked Voltron to read trade news,
// understand volatility from it, and watch the Fear & Greed Index. This
// module does exactly that — as context and as a shadow A/B, because the
// backtest decides whether any of it may gate a signal, not the vibes.
//
// Sources are free and keyless on purpose: alternative.me's public Fear &
// Greed API, and RSS from CoinDesk, Cointelegraph, Decrypt, The Block and
// the Federal Reserve. Nothing here needs Franklin to sign up for anything.
// Classification is transparent keyword rules, shown with the headline, so
// a wrong tag is visible rather than hidden inside a model score.
//
// Timing rule that outranks everything else here: a boundary signal has a
// 15-second emission cutoff, so fundamentals are never fetched on the
// signalling path. Quiet minutes refresh the cache (at most every 10
// minutes, failures included); boundary cycles only read the cached row.
export const FUNDAMENTALS_REFRESH_MS = 10 * 60000;
export const NEWS_SOURCES = Object.freeze([
  { name: 'CoinDesk', url: 'https://www.coindesk.com/arc/outboundfeeds/rss/' },
  { name: 'Cointelegraph', url: 'https://cointelegraph.com/rss' },
  { name: 'Decrypt', url: 'https://decrypt.co/feed' },
  { name: 'The Block', url: 'https://www.theblock.co/rss.xml' },
  { name: 'Federal Reserve', url: 'https://www.federalreserve.gov/feeds/press_all.xml' },
]);

const ASSET_PATTERNS = [
  ['BTC', /\b(bitcoin|btc)\b/i],
  ['ETH', /\b(ethereum|eth|ether)\b/i],
  ['SOL', /\b(solana|sol)\b/i],
  ['XRP', /\b(xrp|ripple)\b/i],
];
const MACRO = /\b(federal reserve|fed|fomc|powell|inflation|cpi|pce|jobs report|payrolls?|unemployment|interest rates?|rate (cut|hike|decision)|treasury|tariffs?|recession|dollar index|dxy|stock market|s&p|nasdaq)\b/i;

// Event categories, most specific first. `high` marks the kinds of stories
// that move a whole market inside minutes — a hack, a Fed decision, an ETF
// verdict, mass liquidations — as opposed to opinion pieces about them.
const CATEGORIES = [
  ['hack', /\b(hack(ed|s)?|exploit(ed|s)?|breach|stolen|drained|compromised|rug ?pull)\b/i, true],
  ['liquidation', /\b(liquidat\w+|short squeeze|long squeeze|open interest (wiped|collapsed)|cascade)\b/i, true],
  ['fed-macro', /\b(fomc|federal reserve (cut|rais|hold|decision|announc)|rate (cut|hike|decision)|powell|cpi|inflation (data|report|rose|fell|came in)|jobs report)\b/i, true],
  ['etf', /\b(etf|spot (bitcoin|ethereum|solana|xrp) (fund|etf)|blackrock|fidelity)\b/i, false],
  ['regulation', /\b(sec|cftc|regulat\w+|lawsuit|court|ban(ned|s)?|approved?|rejected?|congress|senate|executive order|strategic reserve)\b/i, false],
  ['exchange', /\b(coinbase|binance|kraken|bybit|okx|upbit|exchange (outage|halt|delist\w*)|delist\w+|withdrawals? (halted|paused|suspended))\b/i, false],
  ['listing', /\b(listing|lists|listed on|perpetuals?|futures (launch|trading))\b/i, false],
  ['stablecoin', /\b(stablecoin|usdt|usdc|tether|circle|depeg\w*)\b/i, false],
  ['upgrade', /\b(upgrade|mainnet|hard fork|testnet|protocol (launch|update))\b/i, false],
  ['flows', /\b(inflows?|outflows?|whale|treasury (buys|bought|purchase)|microstrategy|strategy (buys|bought)|accumulat\w+|sell-?off)\b/i, false],
  ['price-move', /\b(surge[sd]?|plunge[sd]?|rall(y|ies|ied)|crash\w*|soars?|tumbles?|all-time high|ath|breaks? (above|below)|jumps?|drops?|slides?)\b/i, false],
];
const HIGH_IMPACT = /\b(hack(ed)?|exploit(ed)?|liquidat\w+|fomc|rate (cut|hike|decision)|etf (approved|rejected|denied)|approved? (the )?(spot|etf)|bans?|halted|outage|depeg\w*|crash\w*|emergency|bankrupt\w*|insolven\w+)\b/i;
const BULLISH = /\b(surge[sd]?|rall(y|ies|ied)|soars?|approved?|inflows?|all-time high|breakthrough|adoption|accumulat\w+|buys|bought|gains?|jumps?|rebound\w*|bullish|record high|rate cut)\b/gi;
const BEARISH = /\b(plunge[sd]?|crash\w*|tumbles?|hack\w*|exploit\w*|outflows?|liquidat\w+|rejected?|denied|ban(ned|s)?|sell-?off|drops?|slides?|bearish|lawsuit|fraud|bankrupt\w*|depeg\w*|rate hike)\b/gi;

export function classifyHeadline(title, description = '', source = '') {
  const text = `${title} ${description}`.slice(0, 600);
  const assets = ASSET_PATTERNS.filter(([, p]) => p.test(text)).map(([a]) => a);
  const macro = source === 'Federal Reserve' || MACRO.test(text);
  const hit = CATEGORIES.find(([, p]) => p.test(text));
  const category = hit ? hit[0] : macro ? 'fed-macro' : 'general';
  const impact = (hit?.[2] || HIGH_IMPACT.test(text)) && !/\b(could|might|predicts?|prediction|analyst|opinion|why|how to|explained|forecast)\b/i.test(title)
    ? 'high' : category === 'general' ? 'low' : 'medium';
  const bull = (text.match(BULLISH) || []).length;
  const bear = (text.match(BEARISH) || []).length;
  const sentiment = bull > bear ? 'bullish' : bear > bull ? 'bearish' : 'neutral';
  return { assets, macro, category, impact, sentiment };
}

const decodeXml = s => String(s || '')
  .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
  .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"')
  .replace(/&#0?39;|&apos;/g, "'").replace(/&nbsp;/g, ' ')
  .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
  .replace(/&amp;/g, '&').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();

// RSS 2.0 is simple enough that a dependency would be heavier than the
// problem. Items without a title or a parseable date are dropped, because
// a headline whose age is unknown can't be decayed honestly.
export function parseRss(xml, source) {
  const items = [];
  for (const match of String(xml).matchAll(/<item[\s>]([\s\S]*?)<\/item>/g)) {
    const block = match[1];
    const tag = name => decodeXml(block.match(new RegExp(`<${name}[^>]*>([\\s\\S]*?)</${name}>`))?.[1]);
    const title = tag('title');
    const publishedAt = Date.parse(tag('pubDate') || tag('dc:date'));
    if (!title || !Number.isFinite(publishedAt)) continue;
    const link = tag('link');
    items.push({ title: title.slice(0, 240), source,
      link: /^https?:\/\//.test(link) ? link.slice(0, 400) : null,
      publishedAt: new Date(publishedAt).toISOString(),
      ...classifyHeadline(title, tag('description'), source) });
  }
  return items;
}

// The same story lands on four sites within the hour. Normalised titles
// catch the copies; the earliest publication wins, since that's when the
// information actually reached the market.
export function dedupeHeadlines(items) {
  const seen = new Map();
  for (const item of [...items].sort((a, b) => a.publishedAt.localeCompare(b.publishedAt))) {
    const key = item.title.toLowerCase().replace(/[^a-z0-9 ]/g, '')
      .split(/\s+/).filter(w => w.length > 2).slice(0, 8).join(' ');
    if (key && !seen.has(key)) seen.set(key, item);
  }
  return [...seen.values()].sort((a, b) => b.publishedAt.localeCompare(a.publishedAt));
}

export const fngBand = value => value == null ? null
  : value <= 24 ? 'extreme-fear' : value <= 44 ? 'fear'
  : value <= 55 ? 'neutral' : value <= 75 ? 'greed' : 'extreme-greed';

export function fearGreedView(rows) {
  const data = (Array.isArray(rows) ? rows : [])
    .map(r => ({ value: Number(r.value), label: r.value_classification,
      at: new Date(Number(r.timestamp) * 1000).toISOString() }))
    .filter(r => Number.isFinite(r.value));
  if (!data.length) return null;
  const current = data[0];
  const avg = n => data.length ? Number((data.slice(0, n)
    .reduce((s, r) => s + r.value, 0) / Math.min(n, data.length)).toFixed(1)) : null;
  const weekAgo = data[7]?.value ?? null;
  return { ...current, band: fngBand(current.value),
    yesterday: data[1]?.value ?? null, weekAgo,
    avg7d: avg(7), avg30d: avg(30),
    change7d: weekAgo == null ? null : current.value - weekAgo,
    trend: weekAgo == null ? 'unknown'
      : current.value - weekAgo >= 5 ? 'improving'
      : weekAgo - current.value >= 5 ? 'worsening' : 'flat',
    history: data.slice(0, 30).reverse(),
    source: 'alternative.me Crypto Fear & Greed Index' };
}

const HOUR = 3600000;
// Recency decay: a hack from 20 minutes ago and one from yesterday are not
// the same market. Half-life is two hours for high impact, one for the rest.
const weight = (item, nowMs) => {
  const ageH = Math.max(0, (nowMs - Date.parse(item.publishedAt)) / HOUR);
  const base = item.impact === 'high' ? 3 : item.impact === 'medium' ? 1 : 0.4;
  return base * 0.5 ** (ageH / (item.impact === 'high' ? 2 : 1));
};

export function newsStateFor(headlines, { nowMs = Date.now(), asset = null } = {}) {
  const relevant = (headlines || []).filter(h => !asset
    || h.assets?.includes(asset) || h.macro
    || (asset !== 'BTC' && h.assets?.includes('BTC') && h.impact === 'high'));
  const lastHour = relevant.filter(h => nowMs - Date.parse(h.publishedAt) <= HOUR);
  const highRecent = relevant.filter(h => h.impact === 'high'
    && nowMs - Date.parse(h.publishedAt) <= 2 * HOUR);
  const score = Number(relevant.reduce((s, h) => s + weight(h, nowMs), 0).toFixed(2));
  const sentimentScore = Number(relevant.reduce((s, h) => s
    + (h.sentiment === 'bullish' ? weight(h, nowMs)
      : h.sentiment === 'bearish' ? -weight(h, nowMs) : 0), 0).toFixed(2));
  return { score, sentimentScore,
    sentiment: sentimentScore > 1 ? 'bullish' : sentimentScore < -1 ? 'bearish' : 'neutral',
    headlinesLastHour: lastHour.length,
    highImpactLast2h: highRecent.length,
    highImpact: highRecent.slice(0, 3).map(h => ({ title: h.title, source: h.source,
      category: h.category, publishedAt: h.publishedAt, assets: h.assets })),
    intensity: highRecent.length ? 'event' : score >= 4 || lastHour.length >= 6 ? 'busy'
      : score >= 1.5 ? 'normal' : 'quiet' };
}

// One volatility state per asset from three transparent inputs. The inputs
// are stored beside the label on every signal, so the shadow record can
// re-derive better thresholds later instead of trusting these forever.
export function volatilityState({ volRatio = null, news = null, fearGreed = null } = {}) {
  const reasons = [];
  const extreme = fearGreed && ['extreme-fear', 'extreme-greed'].includes(fearGreed.band);
  if (news?.highImpactLast2h) reasons.push(`${news.highImpactLast2h} high-impact headline(s) in the last 2h`);
  if (volRatio != null && volRatio >= 2.5) reasons.push(`ATR14/ATR60 ${volRatio} — realized volatility well above its hour`);
  else if (volRatio != null && volRatio >= 1.5) reasons.push(`ATR14/ATR60 ${volRatio} — expanding`);
  else if (volRatio != null && volRatio > 1.2) reasons.push(`ATR14/ATR60 ${volRatio} — mildly expanding`);
  if (news?.intensity === 'busy') reasons.push(`news flow busy (${news.headlinesLastHour} headlines in the last hour)`);
  if (extreme) reasons.push(`Fear & Greed ${fearGreed.value} (${fearGreed.label})`);
  const state = news?.highImpactLast2h || (volRatio != null && volRatio >= 2.5)
    ? 'event-driven'
    : (volRatio != null && volRatio >= 1.5) || news?.intensity === 'busy' || extreme
      ? 'elevated' : 'calm';
  return { state, volRatio, reasons,
    label: state === 'event-driven' ? 'Event-driven volatility'
      : state === 'elevated' ? 'Elevated volatility' : 'Calm volatility' };
}

export async function fetchFundamentals(fetcher = fetch, nowMs = Date.now()) {
  const get = async url => {
    const res = await fetcher(url, { headers: { 'User-Agent': 'Voltron/1.0 (+binary trader fundamentals)' },
      signal: AbortSignal.timeout(8000) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res;
  };
  const [fngResult, ...feedResults] = await Promise.allSettled([
    get('https://api.alternative.me/fng/?limit=31').then(r => r.json()),
    ...NEWS_SOURCES.map(async s => parseRss(await (await get(s.url)).text(), s.name)),
  ]);
  const sources = NEWS_SOURCES.map((s, i) => ({ name: s.name,
    ok: feedResults[i].status === 'fulfilled',
    items: feedResults[i].status === 'fulfilled' ? feedResults[i].value.length : 0 }));
  const headlines = dedupeHeadlines(feedResults
    .filter(r => r.status === 'fulfilled').flatMap(r => r.value)
    .filter(h => nowMs - Date.parse(h.publishedAt) <= 48 * HOUR
      && Date.parse(h.publishedAt) <= nowMs + 15 * 60000))
    .slice(0, 80);
  return { fetchedAt: new Date(nowMs).toISOString(),
    fearGreed: fngResult.status === 'fulfilled' ? fearGreedView(fngResult.value?.data) : null,
    headlines, sources,
    fngOk: fngResult.status === 'fulfilled' };
}

// Cache in the database, one row. Refresh at most every 10 minutes counting
// failed attempts too, so a dead feed can't turn the minute cycle into a
// hammer. A failed refresh keeps the last good payload with its age; an
// empty section would tell Franklin less than slightly old news does.
export async function fundamentals(pool, { fetcher = fetch, now = Date.now,
  refresh = true } = {}) {
  await pool.query(`CREATE TABLE IF NOT EXISTS binary_fundamentals_cache (
    id INT PRIMARY KEY, payload JSON DEFAULT NULL,
    fetched_at DATETIME(3) DEFAULT NULL, attempted_at DATETIME(3) DEFAULT NULL
  ) ENGINE=InnoDB`);
  const [rows] = await pool.execute(
    'SELECT payload, fetched_at, attempted_at FROM binary_fundamentals_cache WHERE id = 1');
  const row = rows?.[0];
  const cached = row?.payload
    ? (typeof row.payload === 'string' ? JSON.parse(row.payload) : row.payload) : null;
  const attempted = row?.attempted_at ? new Date(row.attempted_at).getTime() : 0;
  if (!refresh || (cached && now() - attempted < FUNDAMENTALS_REFRESH_MS))
    return cached && { ...cached, cacheAgeSeconds: Math.round((now() - Date.parse(cached.fetchedAt)) / 1000) };
  const stamp = new Date(now());
  try {
    const fresh = await fetchFundamentals(fetcher, now());
    // A refresh that came back empty-handed doesn't overwrite real data.
    const usable = fresh.fearGreed || fresh.headlines.length;
    const merged = usable ? { ...fresh,
      fearGreed: fresh.fearGreed || cached?.fearGreed || null,
      headlines: fresh.headlines.length ? fresh.headlines : cached?.headlines || [] } : cached;
    await pool.execute(
      `INSERT INTO binary_fundamentals_cache (id, payload, fetched_at, attempted_at)
       VALUES (1, ?, ?, ?) ON DUPLICATE KEY UPDATE
       payload=VALUES(payload), fetched_at=VALUES(fetched_at), attempted_at=VALUES(attempted_at)`,
      [merged ? JSON.stringify(merged) : null,
       merged ? new Date(merged.fetchedAt) : null, stamp]);
    return merged && { ...merged, cacheAgeSeconds: Math.round((now() - Date.parse(merged.fetchedAt)) / 1000) };
  } catch {
    await pool.execute(
      `INSERT INTO binary_fundamentals_cache (id, payload, fetched_at, attempted_at)
       VALUES (1, ?, ?, ?) ON DUPLICATE KEY UPDATE attempted_at=VALUES(attempted_at)`,
      [cached ? JSON.stringify(cached) : null,
       cached ? new Date(cached.fetchedAt) : null, stamp]).catch(() => {});
    return cached && { ...cached, cacheAgeSeconds: Math.round((now() - Date.parse(cached.fetchedAt)) / 1000) };
  }
}

// The context attached to an asset (and stored on its signal). `pair` is
// BTC/USD style; headlines carry bare tickers.
export function assetFundamentals(cache, pair, volRatio, nowMs = Date.now()) {
  if (!cache) return null;
  const news = newsStateFor(cache.headlines, { nowMs, asset: pair.split('/')[0] });
  const volatility = volatilityState({ volRatio, news, fearGreed: cache.fearGreed });
  const fng = cache.fearGreed;
  return { volatility, news,
    fearGreed: fng && { value: fng.value, label: fng.label, band: fng.band, trend: fng.trend, change7d: fng.change7d ?? null, avg7d: fng.avg7d, avg30d: fng.avg30d },
    // Pre-registered shadow flags from the 120-day backtest
    // (docs/binary-fundamentals.md). Logged, never gating, deleted if
    // fresh data fails them rather than re-tuned.
    shadowFlags: { fngImproving10: (fng?.change7d ?? null) != null && fng.change7d >= 10,
      volAbove15: volRatio != null && volRatio > 1.5 },
    fetchedAt: cache.fetchedAt,
    contextLine: `Fear & Greed ${fng ? `${fng.value} (${fng.label}, ${fng.trend})` : 'unavailable'}`
      + ` · ${volatility.label.toLowerCase()} · news ${news.intensity}, ${news.sentiment}`
      + (news.highImpact.length
        ? ` · ⚠ high-impact: ${news.highImpact[0].title} (${news.highImpact[0].source})` : '') };
}
