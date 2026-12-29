import test from 'node:test';
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createServer } from 'vite';

test('history survives refresh with legacy and incomplete saved records', async t => {
  const vite = await createServer({ server: { middlewareMode: true, hmr: false, ws: false, watch: null } });
  t.after(() => vite.close());
  const { BookingHistory } = await vite.ssrLoadModule('/src/Automation.jsx');
  const selection = { home: 'Home team', away: 'Away team', label: 'Saved selection', probability: 71 };
  const base = { code: 'TESTONLY', created_at: '2026-12-01T12:00:00Z', expires_at: '2026-12-02T12:00:00Z', stake: 0 };
  const render = bookings => renderToStaticMarkup(createElement(BookingHistory, { bookings }));

  for (const details of [{ selection }, { selections: [selection] }]) {
    assert.match(render([{ ...base, ...details }]), /Home team/);
  }
  for (const details of [{}, { selections: null }, { selections: [] }, { selections: [null] },
    { selections: [{ ...selection, probability: undefined }] }]) {
    const html = render([{ ...base, ...details }, { ...base, code: 'ANOTHER', selections: [selection] }]);
    assert.match(html, /Saved record details are unavailable/);
    assert.match(html, /Home team/);
    assert.doesNotMatch(html, /NaN/);
  }
  assert.match(render([null]), /Saved record details are unavailable/);
  assert.match(render(undefined), /History is temporarily unavailable/);
  assert.match(render([]), /Verified codes will appear here/);

  // Pagination: 12 bookings render 5 per page with Previous/Next controls.
  const many = Array.from({ length: 12 }, (_, i) => ({
    ...base, code: 'CODE' + String(i).padStart(2, '0'),
    created_at: new Date(Date.parse(base.created_at) - i * 60000).toISOString(),
    selections: [{ ...selection, home: 'Team ' + i }],
  }));
  const page = render(many);
  assert.match(page, /Showing 1–5 of 12 bookings/);
  assert.match(page, /Page 1 of 3/);
  assert.match(page, /Team 0/);
  assert.doesNotMatch(page, /Team 5/);
  assert.match(page, /aria-label="Booking history pages"/);
  // No manual settlement controls: tickets settle automatically.
  assert.doesNotMatch(page, /Auto-settle|settle-btn|>Won<|>Lost</);
});

test('bookings styles do not depend on visiting Accounting first, and only the page header is a hero', async () => {
  const { readFile } = await import('node:fs/promises');
  const [main, accounting, bookings] = await Promise.all([
    readFile(new URL('../src/main.jsx', import.meta.url), 'utf8'),
    readFile(new URL('../src/Accounting.jsx', import.meta.url), 'utf8'),
    readFile(new URL('../src/bookings.css', import.meta.url), 'utf8'),
  ]);
  // Bookings (and the Binary Trader) use accounting-panel/table/hint classes.
  // Those styles must ship with the entry bundle, not the lazy Accounting
  // chunk, or opening Bookings first renders an unstyled page.
  assert.match(main, /import '\.\/accounting\.css';/);
  assert.doesNotMatch(accounting, /accounting\.css/);
  // Slip and panel headers are .auto-line:first-child inside their own cards.
  // The hero selector must stay scoped to the page header, or every slip
  // title gets painted near-black on dark green.
  assert.match(bookings, /\.auto-mode > \.auto-line:first-child \{/);
  assert.doesNotMatch(bookings, /\.auto-mode \.auto-line:first-child/);
});

test('slips render a real code prominently, and the fallback says why there is none', async t => {
  const vite = await createServer({ server: { middlewareMode: true, hmr: false, ws: false, watch: null } });
  t.after(() => vite.close());
  const { SlipsView } = await vite.ssrLoadModule('/src/Automation.jsx');
  const leg = i => ({ fixtureId: 'f' + i, home: 'Home ' + i, away: 'Away ' + i, league: 'Premier League',
    label: 'Both teams to score: Yes', probability: 61.2, odds: 1.65, kickoff: '2026-12-20T17:30:00Z' });
  const slip = { id: 'safer', label: 'Safer', blurb: 'Strongest legs.', combinedOdds: 7.4,
    window: 'Today (Africa/Lagos)', legs: [1, 2, 3, 4, 5].map(leg), copyText: 'x' };
  const tier = { target: 5, label: '5 odds', combinedOdds: 7.4, ticketProbability: 8.4,
    window: 'Today (Africa/Lagos)', legs: slip.legs, copyText: 'x' };
  const base = { configured: { selections: true }, oddspapi: null,
    selections: { source: 'SportyBet booking codes', fetchedAt: '2026-12-20T07:30:00Z',
      note: 'Every code came from SportyBet itself.', slips: [slip], ladder: [tier,
        { target: 1000, label: '1000 odds', unavailable: true, reason: 'The pool only reaches 400.' }] } };
  const coded = { bookingCode: 'AB12CD', codeUrl: 'https://www.sportybet.com/ng/?c=ng&shareCode=AB12CD',
    codeExpiresAt: '2026-12-21T07:30:00Z' };
  const live = renderToStaticMarkup(createElement(SlipsView, { data: { ...base, selections: { ...base.selections,
    slips: [{ ...slip, ...coded }], ladder: [{ ...tier, ...coded }, base.selections.ladder[1]],
    codes: { status: 'live', generatedAt: '2026-12-20T07:30:00Z',
      sync: { bookableFixtures: 30, storedFixtures: 37, codes: 11, upstreamCalls: 68 } } } } }));
  assert.match(live, /SportyBet codes ready/);
  assert.match(live, /AB12CD/);
  assert.match(live, /Copy code/);
  assert.match(live, /Open in SportyBet/);
  assert.match(live, /Code expires/);
  assert.match(live, /7\.40<\/strong><small>combined on SportyBet/);
  assert.match(live, /8\.6%<\/b> whole ticket/); // slips carry their chance too
  assert.match(live, /₦7,400<\/b> back on ₦1,000/);
  assert.match(live, /Not reachable today/);
  assert.doesNotMatch(live, /NaN|no booking code until/);

  const fallback = renderToStaticMarkup(createElement(SlipsView, { data: { ...base, selections: { ...base.selections,
    note: 'The last code sync didn\'t produce usable codes (SportyBet rate limit exceeded), so these are copyable selections.',
    slips: [{ ...slip, bookingCode: null, codeError: 'SportyBet rate-limited the sync partway through, so this ticket was not booked.' }],
    codes: { status: 'fallback', reason: 'rate limited', syncStatus: { attemptsUsed: 1, maxAttempts: 4,
      message: "Attempt 1 of 4 ran at 20 Dec, 14:14 WAT. SportyBet rate-limited it (19411), so Voltron stopped there and won't call SportyBet again today. Next attempt: 21 Dec, 00:00 WAT." } } } } }));
  assert.match(fallback, /Manual entry · no code right now/);
  // Said once at section level, not as an amber banner on every ticket.
  assert.equal(fallback.match(/No verified SportyBet codes right now/g).length, 1);
  assert.match(fallback, /manual-tag[^>]*>Manual entry/);
  assert.doesNotMatch(fallback, /booking-code-missing|SPORTYBET_AUTOMATION|pinnacle\+30/);
  assert.match(fallback, /Home 1/);
  assert.match(fallback, /SportyBet code sync:/);
  assert.match(fallback, /Attempt 1 of 4 ran at 20 Dec, 14:14 WAT/);
  assert.match(fallback, /Next attempt: 21 Dec, 00:00 WAT/);
  assert.doesNotMatch(fallback, /Copy code|NaN|16:14/);

  // Slips kicked off but the ladder still has live tickets: the ladder shows.
  const ladderOnly = renderToStaticMarkup(createElement(SlipsView, { data: { ...base, selections: { ...base.selections,
    slips: [], ladder: [{ ...tier, ...coded }], codes: { status: 'live', generatedAt: '2026-12-20T07:30:00Z' } } } }));
  assert.match(ladderOnly, /kicked off/);
  assert.match(ladderOnly, /AB12CD/);
});

test('polish regressions: a loss is never tier green, and the stake caption names the binding limit', async () => {
  const { readFile } = await import('node:fs/promises');
  const [trader, polish] = await Promise.all([
    readFile(new URL('../src/BinaryTrader.jsx', import.meta.url), 'utf8'),
    readFile(new URL('../src/polish.css', import.meta.url), 'utf8'),
  ]);
  // The chip used to take the tier indicator's fill as an inline style, so
  // a Tier 1 loss rendered deep green beside the wins. Result owns the
  // fill now; the tier only rings it.
  assert.doesNotMatch(trader, /binary-chip[^>]*style=\{tierStyle/);
  assert.match(trader, /boxShadow: `0 0 0 2px \$\{e\.indicator\.border\}`/);
  assert.match(polish, /\.binary-chip\.lost \{ background: var\(--red\)/);
  assert.match(trader, /signal-banner/); // live signal pinned above the switch
  assert.doesNotMatch(trader, /you asked for frequency|decisive/);

  const { suggestedUnitDetail, suggestedUnit } = await import('../src/stake.js');
  const data = {
    balance: 5662000, goal: { net: 601500 }, monthly: { stakeUsed: 2050000, net: 601500 },
    lifetime: { pendingStake: 150000 },
    recentSettledStakes: Array(10).fill(100000),
    settings: { openingBalance: 5000000, targetProfit: 2500000, goalStyle: 'balanced',
      maxStake: 250000, monthlyStakeBudget: 4000000, monthlyLossLimit: 1500000 },
  };
  const detail = suggestedUnitDetail(data);
  assert.equal(detail.amount, 25000); // the 0.5% phase unit, not the ₦1,000 median
  assert.match(detail.reason, /0\.5% protect the base unit/);
  assert.equal(suggestedUnit(data), detail.amount); // worker math unchanged

  const { money, signedMoney, ago, plainCopy, dateOnly } = await import('../src/format.js');
  assert.equal(money(100000), '₦1,000');
  assert.equal(signedMoney(812000), '+₦8,120');
  assert.equal(ago(3197), '2 days ago');
  assert.equal(dateOnly('2026-12-21'), '21 Dec 2026');
  assert.doesNotMatch(plainCopy('off (SPORTYBET_AUTOMATION), pinnacle+30 odds, p=0.93, 3197 minutes ago'),
    /SPORTYBET|pinnacle\+30|p=|3197/);
});

test('two-loss adaptation card renders normal and protection states', async t => {
  const vite = await createServer({ server: { middlewareMode: true, hmr: false, ws: false, watch: null } });
  t.after(() => vite.close());
  const { AdaptationSection } = await vite.ssrLoadModule('/src/BinaryTrader.jsx');
  const base = { consecutiveDeliveredLosses: 1, triggerLossesNeeded: 2,
    episodeCount: 3, exitCondition: 'First delivered win in protection, or 6 hours.',
    honestLimit: 'This cannot guarantee a second loss never follows a first.',
    replay: { baseline: { delivered: 340, maxChain: 7, units: 11 },
      adapted: { delivered: 300, maxChain: 4, units: 14, episodes: 40 },
      frequencyCost: 11.8, note: 'BOS gate measured forward.' } };
  const normal = renderToStaticMarkup(createElement(AdaptationSection,
    { adaptation: { ...base, mode: 'normal', activeEpisode: null } }));
  assert.match(normal, /Two-loss adaptation/);
  assert.match(normal, /1 of 2/);
  assert.match(normal, /longest loss chain 7/);
  const protection = renderToStaticMarkup(createElement(AdaptationSection,
    { adaptation: { ...base, mode: 'protection',
      activeEpisode: { triggeredAt: '2026-12-26T15:00:00Z',
        triggerCombos: ['BTC/USD|CALL'],
        protectionDelivered: { won: 0, lost: 1, draws: 0 } } },
      now: Date.parse('2026-12-26T16:00:00Z') }));
  assert.match(protection, /PROTECTION — Strong only/);
  assert.match(protection, /BTC\/USD CALL/);
  assert.match(protection, /shadow-logged, not delivered/);
  assert.doesNotMatch(protection, /NaN|undefined/);
});


test('daily profit and loss section renders segments without dashes in its copy', async t => {
  const vite = await createServer({ server: { middlewareMode: true, hmr: false, ws: false, watch: null } });
  t.after(() => vite.close());
  const { DailySection } = await vite.ssrLoadModule('/src/BinaryTrader.jsx');
  const tally = { won: 2, lost: 1, draws: 0, n: 3, winRate: 66.7,
    grossProfitUnits: 1.6, grossLossUnits: 1, profitFactor: 1.6, netUnits: 0.6, units: 0.6,
    tiers: { strong: { won: 2, lost: 0, draws: 0, n: 2, winRate: 100,
        grossProfitUnits: 1.6, grossLossUnits: 0, profitFactor: null, netUnits: 1.6, units: 1.6 },
      standard: { won: 0, lost: 1, draws: 0, n: 1, winRate: 0,
        grossProfitUnits: 0, grossLossUnits: 1, profitFactor: 0, netUnits: -1, units: -1 },
      frequent: { won: 0, lost: 0, draws: 0, n: 0, winRate: null,
        grossProfitUnits: 0, grossLossUnits: 0, profitFactor: null, netUnits: 0, units: 0 } } };
  const daily = { definition: 'Profit factor means gross profit units divided by gross loss units.',
    period: { from: '2026-12-22', to: '2026-12-29', days: 8 },
    days: [{ date: '2026-12-29', combinedDelivered: tally }],
    totals: { combinedDelivered: tally } };
  const html = renderToStaticMarkup(createElement(DailySection, { daily }));
  assert.match(html, /Daily profit and loss/);
  assert.match(html, /Combined delivered/);
  assert.match(html, /Crypto delivered/);
  assert.match(html, /Forex shadow/);
  assert.match(html, /Profit factor/);
  assert.match(html, /plus 0\.60/);
  assert.match(html, /minus 1\.00/);
  assert.doesNotMatch(html.replace(/<[^>]+>/g, ' '), /[-\u2010-\u2015]/);
  assert.doesNotMatch(html, /NaN|undefined/);
});
