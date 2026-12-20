import test from 'node:test';
import assert from 'node:assert/strict';
import { parseRss, classifyHeadline, dedupeHeadlines, fearGreedView,
  newsStateFor, volatilityState, assetFundamentals, fundamentals } from './binary-fundamentals.js';
import { formatBinarySignalMessage } from './telegram.js';

const rss = `<rss><channel>
<item><title><![CDATA[Exchange hacked, $200M in Bitcoin stolen]]></title><link>https://example.com/a</link><pubDate>Sun, 20 Dec 2026 07:00:00 GMT</pubDate><description>BTC plunges</description></item>
<item><title>Analyst predicts Ethereum could surge</title><link>https://example.com/b</link><pubDate>Sun, 20 Dec 2026 07:30:00 GMT</pubDate></item>
<item><title>No date here</title></item></channel></rss>`;

test('fundamentals parse RSS, classify events, and keep opinion out of high impact', () => {
  const items = parseRss(rss, 'Test');
  assert.equal(items.length, 2);
  assert.equal(items[0].category, 'hack');
  assert.equal(items[0].impact, 'high');
  assert.deepEqual(items[0].assets, ['BTC']);
  assert.equal(items[0].sentiment, 'bearish');
  assert.notEqual(items[1].impact, 'high');
  assert.equal(classifyHeadline('FOMC rate decision: Federal Reserve cuts rates').category, 'fed-macro');
  assert.equal(classifyHeadline('XRP ETF inflows hit record').assets[0], 'XRP');
  const dup = dedupeHeadlines([...items, { ...items[0], source: 'Other', publishedAt: '2026-12-20T07:10:00.000Z' }]);
  assert.equal(dup.length, 2);
});

test('fear greed view and volatility state are transparent', () => {
  const rows = Array.from({ length: 31 }, (_, i) => ({ value: String(13 + i),
    value_classification: 'Extreme Fear', timestamp: String(1797724800 - i * 86400) }));
  const fng = fearGreedView(rows);
  assert.equal(fng.value, 13); assert.equal(fng.band, 'extreme-fear');
  assert.equal(fng.yesterday, 14); assert.ok(fng.avg30d > 13);
  assert.equal(volatilityState({ volRatio: 1.0 }).state, 'calm');
  assert.equal(volatilityState({ volRatio: 1.6 }).state, 'elevated');
  assert.equal(volatilityState({ volRatio: 2.6 }).state, 'event-driven');
  assert.equal(volatilityState({ volRatio: 1.0, fearGreed: fng }).state, 'elevated');
});

test('news state decays and asset context warns on high impact', () => {
  const now = Date.parse('2026-12-20T07:40:00Z');
  const headlines = parseRss(rss, 'Test');
  const news = newsStateFor(headlines, { nowMs: now, asset: 'BTC' });
  assert.equal(news.intensity, 'event'); assert.equal(news.highImpactLast2h, 1);
  const old = newsStateFor(headlines, { nowMs: now + 12 * 3600000, asset: 'BTC' });
  assert.equal(old.highImpactLast2h, 0); assert.ok(old.score < news.score);
  const ctx = assetFundamentals({ fetchedAt: new Date(now).toISOString(), headlines,
    fearGreed: fearGreedView([{ value: '13', value_classification: 'Extreme Fear', timestamp: '1797724800' }]) },
    'BTC/USD', 1.4, now);
  assert.match(ctx.contextLine, /Fear & Greed 13/);
  assert.match(ctx.contextLine, /high-impact/);
  const msg = formatBinarySignalMessage({ pair: 'BTC/USD', price: 1, fundamentals: ctx,
    signal: { direction: 'CALL', tier: 1, tierName: 'Strong', confidencePercent: 57.6, reasons: ['x < y'] },
    expiresAt: new Date(now + 60000) });
  assert.match(msg, /Fundamentals:/); assert.doesNotMatch(msg, /x < y/);
});

test('fundamentals cache refreshes at most every 10 minutes and keeps stale data on failure', async () => {
  let row = null, calls = 0;
  const pool = { query: async () => [[]],
    execute: async (sql, args) => {
      if (sql.startsWith('SELECT')) return [row ? [row] : []];
      if (sql.includes('attempted_at=VALUES') && sql.includes('payload=VALUES'))
        row = { payload: args[0], fetched_at: args[1], attempted_at: args[2] };
      else if (row) row.attempted_at = args[2];
      return [{ affectedRows: 1 }];
    } };
  const fetcher = async url => { calls++;
    if (url.includes('alternative.me')) return { ok: true, json: async () => ({ data: [{ value: '20', value_classification: 'Extreme Fear', timestamp: '1797724800' }] }) };
    return { ok: true, text: async () => rss }; };
  const now = Date.parse('2026-12-20T07:40:00Z');
  const first = await fundamentals(pool, { fetcher, now: () => now });
  assert.equal(first.fearGreed.value, 20); assert.ok(first.headlines.length);
  const n = calls;
  await fundamentals(pool, { fetcher, now: () => now + 60000 });
  assert.equal(calls, n, 'cached within 10 minutes');
  const boundary = await fundamentals(pool, { fetcher, now: () => now + 3600000, refresh: false });
  assert.equal(calls, n, 'boundary cycles never fetch');
  assert.equal(boundary.fearGreed.value, 20);
  const failed = await fundamentals(pool, { fetcher: async () => { throw new Error('down'); }, now: () => now + 3600000 });
  assert.equal(failed.fearGreed.value, 20, 'stale beats empty');
});
