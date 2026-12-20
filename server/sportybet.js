const baseUrl = 'https://www.sportybet.com/api/ng/';
const sports = { soccer: 'sr:sport:1', basketball: 'sr:sport:2' };
const timeTolerance = 15 * 60 * 1000;
const hour = 60 * 60 * 1000;
const pageSize = 100;

function fail(status, message) {
  throw Object.assign(new Error(message), { status });
}

const soccerOutcomes = {
  home_win: ['1', '1X2', 'Home'],
  draw: ['1', '1X2', 'Draw'],
  away_win: ['1', '1X2', 'Away'],
  double_chance_1x: ['10', 'Double Chance', 'Home or Draw'],
  double_chance_x2: ['10', 'Double Chance', 'Draw or Away'],
  double_chance_12: ['10', 'Double Chance', 'Home or Away'],
  '1x': ['10', 'Double Chance', 'Home or Draw'],
  x2: ['10', 'Double Chance', 'Draw or Away'],
  btts_yes: ['29', 'GG/NG', 'Yes'],
  btts_no: ['29', 'GG/NG', 'No'],
  btts: ['29', 'GG/NG', 'Yes'],
};

export function marketFor(pick) {
  const key = pick.id.split(':').at(-1);
  const live = pick.kind === 'live';
  if (pick.sport === 'soccer') {
    const match = Object.hasOwn(soccerOutcomes, key) && soccerOutcomes[key];
    if (match) return match;
    const score = live && /^score_(\d+)_(\d+)$/.exec(key);
    if (score) return ['45', 'Correct Score', `${score[1]}:${score[2]}`];
  }

  const includesOvertime = pick.sport === 'basketball' && !live;
  const total = /^(?:total_)?(over|under)(?:\d+(?:\.\d+)?)?$/.exec(key);
  const line = pick.line ?? (live && total ? Number.parseFloat(key.slice(total[1].length)) : NaN);
  if (total && Number.isFinite(line) && Object.hasOwn(sports, pick.sport)) {
    // Live forecasts cover regulation only. Never substitute market 225 for market 18.
    return [includesOvertime ? '225' : '18', includesOvertime ? 'Over/Under (incl. overtime)' : 'Over/Under',
      `${total[1] === 'over' ? 'Over' : 'Under'} ${line}`, `total=${line}`];
  }
  if (includesOvertime && Number.isFinite(line) && ['spread_home', 'spread_away'].includes(key)) {
    const home = key === 'spread_home';
    return ['223', 'Handicap (incl. overtime)', `${home ? 'Home' : 'Away'} (${line > 0 ? '+' : ''}${line})`,
      `hcp=${home ? line : -line}`];
  }
  return null;
}

export function bookableLiveMarkets(fixture, prediction) {
  if (prediction.state !== 'ready') return [];
  if (fixture.sport === 'basketball') {
    return prediction.markets.filter(m => !m.settled && m.category === 'totals'
      && marketFor({ ...m, sport: fixture.sport, kind: 'live' }));
  }
  if (fixture.sport !== 'soccer') return [];
  const prefix = `${fixture.id}:live:`;
  const markets = prediction.markets.filter(m => !m.settled);
  for (const [key, label, outcome] of [['home_win', `${fixture.home} win`, 'home'], ['draw', 'Full-time draw', 'draw'], ['away_win', `${fixture.away} win`, 'away']]) {
    if (Number.isFinite(prediction.outcomes?.[outcome])) markets.push({ id: prefix + key, label, probability: prediction.outcomes[outcome] });
  }
  for (const { home, away, probability } of prediction.scenarios) {
    if (home <= 4 && away <= 4) markets.push({ id: `${prefix}score_${home}_${away}`, label: `Correct score ${home}–${away}`, probability });
  }
  return [...new Map(markets.filter(m => marketFor({ ...m, sport: fixture.sport, kind: 'live' }))
    .map(market => [market.id, market])).values()];
}

const clubAliases = new Map([
  // Sportradar/SportyBet sometimes prefixes sponsor/brand names to the
  // same club ESPN lists under its sporting name.
  ['bg tampines rovers', 'tampines rovers'],
  ['fk kauno zalgiris', 'kauno zalgiris'],
  ['kuopion palloseura', 'kups kuopio'],
  ['man city', 'manchester city'], ['man utd', 'manchester united'],
  ['wolves', 'wolverhampton wanderers'], ['tottenham hotspur', 'tottenham'],
  ['nottingham forest', 'nottingham forest'], ['nottm forest', 'nottingham forest'],
  ['brighton and hove albion', 'brighton'], ['brighton hove albion', 'brighton'],
  ['ac milan', 'milan'], ['internazionale', 'inter milan'],
  ['la clippers', 'los angeles clippers'], ['la lakers', 'los angeles lakers'],
]);
const clubPrefixes = new Set(['afc', 'fc', 'cf', 'sc', 'fk']);
const clubSuffixes = new Set(['afc', 'fc', 'cf', 'sc', 'club', 'fk']);

export function teamName(name) {
  const words = String(name ?? '').normalize('NFD').replace(/\p{M}/gu, '').toLowerCase()
    .replace(/[’']/g, '').replace(/[^a-z0-9]+/g, ' ').trim().split(/\s+/).filter(Boolean);
  while (words.length > 1 && clubPrefixes.has(words[0])) words.shift();
  while (words.length > 1 && clubSuffixes.has(words.at(-1))) words.pop();
  const normalized = words.join(' ');
  return clubAliases.get(normalized) || normalized;
}

function fixturesFrom(tournaments) {
  if (!Array.isArray(tournaments) || tournaments.some(t => !Array.isArray(t?.events))) {
    fail(502, 'SportyBet sent an unrecognized fixture list.');
  }
  return tournaments.flatMap(t => t.events);
}

export function matchFixture(pick, events, now) {
  const home = teamName(pick.home), away = teamName(pick.away);
  const kickoff = Date.parse(pick.kickoff);
  const live = pick.kind === 'live';
  if (!home || !away || !Number.isFinite(kickoff) || (!live && kickoff <= now)) return null;
  const candidates = events.filter(event =>
    /^sr:match:\d+$/.test(event.eventId) && event.sport?.id === sports[pick.sport] &&
    Number(event.status) === (live ? 1 : 0) && event.banned !== true &&
    Math.abs(Number(event.estimateStartTime) - kickoff) <= timeTolerance &&
    (live || Number(event.estimateStartTime) > now) &&
    teamName(event.homeTeamName) === home && teamName(event.awayTeamName) === away);
  const unique = new Map(candidates.map(event => [event.eventId, event]));
  return unique.size === 1 ? unique.values().next().value : null;
}

// A whole totals line can be spelled total=2, total=2.0, "Over 2" or
// "Over 2.0" depending on which feed wrote it. Those are the same market,
// so compare the number, not the spelling — and submit SportyBet's own
// specifier back to it, never our rendering of it.
const totalLine = text => {
  const m = /^(?:total=)?(\d+(?:\.\d+)?)$/.exec(String(text || '').trim());
  return m ? Number(m[1]) : null;
};
const sameSpecifier = (wanted, actual) => wanted === actual
  || (wanted.startsWith('total=') && actual.startsWith('total=')
    && totalLine(wanted) != null && totalLine(wanted) === totalLine(actual));
const sameOutcomeLabel = (wanted, actual) => {
  if (wanted === actual) return true;
  const w = /^(Over|Under) (\d+(?:\.\d+)?)$/.exec(wanted);
  const a = /^(Over|Under) (\d+(?:\.\d+)?)$/.exec(String(actual || '').trim());
  return Boolean(w && a && w[1] === a[1] && Number(w[2]) === Number(a[2]));
};

export function matchOutcome(event, pick, specification) {
  const [marketId, name, label, specifier = ''] = specification;
  const product = pick.kind === 'live' ? 1 : 3;
  const matches = (event.markets || []).flatMap(market => {
    if (String(market.id) !== marketId || market.name !== name || Number(market.product) !== product ||
        market.banned === true || Number(market.status) !== 0 || !sameSpecifier(specifier, market.specifier || '')) return [];
    return (market.outcomes || []).filter(outcome => sameOutcomeLabel(label, outcome.desc) && Number(outcome.isActive) === 1 &&
      Number.isFinite(Number(outcome.odds)) && Number(outcome.odds) > 1 && /^\d+$/.test(outcome.id))
      .map(outcome => ({ eventId: event.eventId, marketId, specifier: market.specifier || '', outcomeId: String(outcome.id), product, odds: Number(outcome.odds) }));
  });
  return matches.length === 1 ? matches[0] : null;
}

const selectionKey = selection => JSON.stringify([
  selection.eventId, selection.marketId, selection.specifier, selection.outcomeId, selection.product,
]);

function verify(booking, selections) {
  if (!Array.isArray(booking?.outcomes) || !Array.isArray(booking.unavailableOutcomes) || booking.unavailableOutcomes.length) return null;
  const loaded = booking.outcomes.flatMap(event => (event.markets || []).flatMap(market => (market.outcomes || []).map(outcome => ({
    eventId: event.eventId, marketId: String(market.id), specifier: market.specifier || '', product: Number(market.product),
    outcomeId: String(outcome.id), odds: Number(outcome.odds), open: event.banned !== true && market.banned !== true &&
      Number(market.status) === 0 && Number(outcome.isActive) === 1,
  }))));
  if (loaded.length !== selections.length || loaded.some(leg => !leg.open || !Number.isFinite(leg.odds) || leg.odds <= 1)) return null;
  const loadedByKey = new Map(loaded.map(leg => [selectionKey(leg), leg.odds]));
  const odds = selections.map(selection => loadedByKey.get(selectionKey(selection)));
  return odds.every(Number.isFinite) ? odds : null;
}

export function createSportyBetBooking({ fetcher = fetch, now = Date.now } = {}) {
  const catalogs = new Map();
  const quotes = new Map();
  // Circuit breaker: once SportyBet says rate-limited (bizCode 19411),
  // every further call in this process fails fast WITHOUT touching
  // upstream. Hammering through a timeout only extends it — the first
  // GitHub Actions run made ~40 doomed calls after the first 19411.
  let rateLimitedUntil = 0;
  let upstreamCalls = 0;

  async function request(route, params, payload) {
    if (now() < rateLimitedUntil) {
      const error = new Error('SportyBet rate limit: backing off, no upstream call made.');
      error.status = 429; error.code = 'SPORTYBET_RATE_LIMITED'; throw error;
    }
    const url = new URL(route, baseUrl);
    url.search = new URLSearchParams(params);
    const options = payload ? { method: 'POST', body: JSON.stringify(payload) } : {};
    let response, body;
    upstreamCalls++;
    try {
      response = await fetcher(url, { ...options, redirect: 'error', signal: AbortSignal.timeout(12000),
        headers: { Accept: 'application/json', 'Content-Type': 'application/json', 'Current-Country': 'NG' } });
      body = await response.json();
    } catch (error) {
      console.warn('SportyBet request unavailable', route, response?.status, error.name, error.cause?.code);
      fail(502, 'SportyBet is unavailable. Try generating the code again.');
    }
    if (!response.ok || body?.bizCode !== 10000 || !body.data) {
      console.warn('SportyBet upstream response', route, response.status, body?.bizCode, body?.message || '');
      if (body?.bizCode === 19411) {
        rateLimitedUntil = now() + 10 * 60000;
        const error = new Error('SportyBet rate limit exceeded; backing off 10 minutes.');
        error.status = 429; error.code = 'SPORTYBET_RATE_LIMITED'; throw error;
      }
      if (route === 'orders/share' && response.status < 500) fail(422, 'SportyBet could not reserve this slip. One or more selections may have closed.');
      fail(502, 'SportyBet could not verify availability for this slip.');
    }
    return body.data;
  }

  async function catalog(sport, live, hours) {
    const key = `${sport}:${live ? 'live' : hours}`;
    const nowMs = now();
    for (const [key, entry] of catalogs) if (entry.expires <= nowMs) catalogs.delete(key);
    if (catalogs.has(key)) return catalogs.get(key).work;
    const work = (async () => {
      const params = { sportId: sports[sport], marketId: sport === 'soccer' ? '1' : '225' };
      if (live) return fixturesFrom(await request('factsCenter/liveOrPrematchEvents', params));
      const page = pageNum => request('factsCenter/pcUpcomingEvents', { ...params, pageSize, pageNum, todayGames: false, timeline: hours });
      const first = await page(1);
      const pages = Math.ceil(Number(first.totalNum) / pageSize);
      if (!Number.isInteger(pages) || pages < 0 || pages > 50) fail(502, 'SportyBet sent an unrecognized fixture count.');
      const events = fixturesFrom(first.tournaments);
      for (let number = 2; number <= pages; number += 3) {
        const batch = await Promise.all(Array.from({ length: Math.min(3, pages - number + 1) }, (_, i) => page(number + i)));
        for (const result of batch) events.push(...fixturesFrom(result.tournaments));
      }
      return events;
    })();
    catalogs.set(key, { work, expires: nowMs + 60000 });
    try { return await work; }
    catch (error) {
      if (catalogs.get(key)?.work === work) catalogs.delete(key);
      throw error;
    }
  }

  // Fetch details only for expanded cards. Booking still rechecks the event independently.
  async function liveOdds(fixture) {
    const key = fixture.providerId;
    const start = now();
    for (const [id, entry] of quotes) if (entry.expires <= start) quotes.delete(id);
    if (!quotes.has(key)) {
      const work = request('factsCenter/event', { eventId: key });
      quotes.set(key, { work, expires: start + 15000 });
    }
    const event = await quotes.get(key).work;
    const checked = matchFixture({ ...fixture, kind: 'live' }, [event], now());
    const prices = {};
    if (!checked || checked.eventId !== key) return prices;
    const keys = new Set(fixture.sport === 'soccer' ? ['btts'] : []);
    for (const market of event.markets || []) {
      if (String(market.id) !== '18') continue;
      const line = /^total=(\d+\.5)$/.exec(market.specifier)?.[1];
      if (line) { keys.add('over' + line); keys.add('under' + line); }
    }
    for (const suffix of keys) {
      const id = fixture.id + ':live:' + suffix;
      const pick = { id, sport: fixture.sport, kind: 'live' };
      const outcome = matchOutcome(checked, pick, marketFor(pick));
      if (outcome) prices[id] = outcome.odds;
    }
    return prices;
  }

  async function book(picks) {
    if (picks.length < 1 || picks.length > 50 || new Set(picks.map(p => p.fixtureId)).size !== picks.length) {
      fail(400, 'Choose 1 to 50 selections, one per match.');
    }
    const specifications = picks.map(pick => {
      const specification = marketFor(pick);
      if (!specification || !sports[pick.sport]) fail(422, `${pick.home} vs ${pick.away} · ${pick.label} has no equivalent SportyBet market.`);
      return specification;
    });
    const start = now();
    const latest = Math.max(0, ...picks.filter(pick => pick.kind !== 'live').map(pick => Date.parse(pick.kickoff) - start));
    const hours = latest <= 48 * hour ? 48 : latest <= 168 * hour ? 168 : 720;
    if (latest > 720 * hour) fail(422, 'SportyBet only lists fixtures up to 30 days ahead.');
    const fixtures = await Promise.all(picks.map(pick => catalog(pick.sport, pick.kind === 'live', hours)));
    const matchedEvents = picks.map((pick, index) => {
      const matched = matchFixture(pick, fixtures[index], now());
      if (!matched) fail(422, `SportyBet has no unique open match for ${pick.home} vs ${pick.away}.`);
      return matched;
    });
    const selections = [];
    for (const [index, matched] of matchedEvents.entries()) {
      const pick = picks[index];
      const event = await request('factsCenter/event', { eventId: matched.eventId });
      const checked = matchFixture(pick, [event], now());
      const selection = checked?.eventId === matched.eventId && matchOutcome(checked, pick, specifications[index]);
      if (!selection) fail(422, `SportyBet does not currently offer ${pick.label} for ${pick.home} vs ${pick.away}.`);
      selections.push(selection);
    }
    const shared = await shareSelections(selections);
    return { code: shared.code, url: shared.url, expiresAt: shared.expiresAt,
      selections: picks.map((pick, index) => ({ id: pick.id, odds: shared.odds[index] })) };
  }

  // The only place a booking code can come from: SportyBet's own
  // orders/share response, then reloaded and checked leg by leg. If the
  // reload is missing a selection, carries an unavailable one, or has
  // already expired, there is no code — Voltron never invents one.
  async function shareSelections(selections) {
    const submitted = selections.map(({ eventId, marketId, specifier, outcomeId }) => ({ eventId, marketId, specifier, outcomeId }));
    const reservation = await request('orders/share', undefined, { selections: submitted });
    const code = reservation.shareCode;
    if (!/^[A-Z0-9]{4,16}$/i.test(code || '') || !verify(reservation, selections)) {
      fail(502, 'SportyBet did not reserve every exact selection.');
    }
    const loaded = await request(`orders/share/${encodeURIComponent(code)}`);
    const odds = verify(loaded, selections);
    const expiresAt = Number(loaded.deadline);
    if (loaded.shareCode !== code || !odds || !Number.isFinite(expiresAt) || expiresAt <= now()) {
      fail(502, 'The SportyBet code did not load with every exact selection. Refresh your picks and try again.');
    }
    const url = new URL('https://www.sportybet.com/ng/');
    url.search = new URLSearchParams({ c: 'ng', shareCode: code });
    return { code, url: url.href, expiresAt, odds };
  }

  async function inspect(code) {
    const normalized = String(code || '').trim().toUpperCase();
    if (!/^[A-Z0-9]{4,24}$/.test(normalized)) fail(400, 'Enter a valid SportyBet booking code.');
    const booking = await request(`orders/share/${encodeURIComponent(normalized)}`);
    if (booking.shareCode && String(booking.shareCode).toUpperCase() !== normalized) fail(502, 'SportyBet returned a different booking code.');
    if (!Array.isArray(booking.outcomes) || booking.outcomes.length < 1 || booking.outcomes.length > 50) {
      fail(422, 'This code does not contain a readable SportyBet ticket.');
    }
    const legs = booking.outcomes.flatMap(event => (event.markets || []).flatMap(market => (market.outcomes || []).map(outcome => ({
      eventId: String(event.eventId || ''),
      sport: event.sport?.id === sports.basketball ? 'basketball' : 'soccer',
      league: event.sport?.category?.tournament?.name || event.sport?.category?.name || 'Other',
      home: String(event.homeTeamName || ''), away: String(event.awayTeamName || ''),
      kickoff: Number.isFinite(Number(event.estimateStartTime)) ? new Date(Number(event.estimateStartTime)).toISOString() : null,
      marketId: String(market.id || ''), market: String(market.name || market.desc || ''),
      specifier: String(market.specifier || ''), outcomeId: String(outcome.id || ''),
      selection: String(outcome.desc || ''), odds: Number(outcome.odds),
      eventStatus: String(event.matchStatus || event.status || ''),
      marketStatus: Number(market.status), outcomeStatus: String(outcome.status || outcome.result || ''),
      eventScore: String(event.setScore || event.gameScore?.at(-1) || ''),
    }))));
    if (!legs.length || legs.some(leg => !leg.eventId || !leg.home || !leg.away || !leg.selection)) {
      fail(422, 'SportyBet returned incomplete games for this code. Check the code and try again.');
    }
    const directStatus = String(booking.status || booking.ticketStatus || booking.betStatus || '').toLowerCase();
    const directPayout = Number(booking.payout ?? booking.winnings ?? booking.returnAmount);
    return { code: normalized, legs, combinedOdds: Number(booking.totalOdds || booking.combinedOdds) || null,
      status: /^(won|lost|void|pending)$/.test(directStatus) ? directStatus : null,
      payout: Number.isFinite(directPayout) && directPayout >= 0 ? Math.round(directPayout * 100) : null,
      expiresAt: Number.isFinite(Number(booking.deadline)) ? new Date(Number(booking.deadline)).toISOString() : null };
  }

  function scoreFrom(event) {
    const candidates = [event.setScore, ...(Array.isArray(event.gameScore) ? event.gameScore.slice(-1) : [event.gameScore])];
    for (const value of candidates) {
      const match = /^(\d+)\s*[:\-]\s*(\d+)$/.exec(String(value || '').trim());
      if (match) return { home: Number(match[1]), away: Number(match[2]) };
    }
    return null;
  }
  function resolveLeg(leg, event) {
    const state = `${event.matchStatus || ''} ${event.status || ''} ${event.eventStatus?.description || ''}`.toLowerCase();
    const final = /\b(ft|aet|pen|finished|ended|complete|completed)\b/.test(state) || Number(event.status) >= 2;
    const score = scoreFrom(event);
    if (!final || !score || /\b(aet|pen)\b|extra.?time|shootout/.test(state)) return { ...leg, status: 'pending', eventScore: score ? `${score.home}:${score.away}` : leg.eventScore };
    const selection = leg.selection.toLowerCase().replace(/\s+/g, ' ').trim();
    const market = leg.market.toLowerCase();
    let won;
    if (leg.sport === 'soccer' && (leg.marketId === '1' || /1x2|match result|full.?time result/.test(market))) {
      const expected = score.home > score.away ? 'home' : score.home === score.away ? 'draw' : 'away';
      won = selection === expected || selection === `${expected} win` || selection === `${expected} team`;
      if (!won && !['home', 'draw', 'away'].some(side => selection === side || selection === `${side} win` || selection === `${side} team`)) return { ...leg, status: 'pending', eventScore: `${score.home}:${score.away}` };
    } else if (leg.sport === 'soccer' && (leg.marketId === '10' || /double chance/.test(market))) {
      const result = score.home === score.away ? 'x' : score.home > score.away ? '1' : '2';
      const pick = selection.replace(/\s/g, '').replace(/home/g, '1').replace(/draw/g, 'x').replace(/away/g, '2').replace(/or/g, '');
      if (!/^(1x|x2|12)$/.test(pick)) return { ...leg, status: 'pending', eventScore: `${score.home}:${score.away}` };
      won = pick.includes(result);
    } else if (leg.sport === 'soccer' && (leg.marketId === '18' || /over.?under|total goals/.test(market))) {
      const pick = /\b(over|under)\s*(\d+(?:\.\d+)?)/i.exec(`${leg.selection} ${leg.specifier}`);
      if (!pick) return { ...leg, status: 'pending', eventScore: `${score.home}:${score.away}` };
      const total = score.home + score.away, line = Number(pick[2]);
      won = pick[1].toLowerCase() === 'over' ? total > line : total < line;
      if (total === line) return { ...leg, status: 'pending', eventScore: `${score.home}:${score.away}`, checkNote: 'Push/void settlement needs bookmaker confirmation.' };
    } else if (leg.sport === 'soccer' && (leg.marketId === '29' || /both teams to score|gg\/ng/.test(market))) {
      const yes = score.home > 0 && score.away > 0;
      if (!/^(yes|no|gg|ng)$/.test(selection)) return { ...leg, status: 'pending', eventScore: `${score.home}:${score.away}` };
      won = ['yes', 'gg'].includes(selection) ? yes : !yes;
    } else if (leg.sport === 'soccer' && (leg.marketId === '45' || /correct score/.test(market))) {
      const pick = /^(\d+)\s*[:\-–]\s*(\d+)$/.exec(leg.selection);
      if (!pick) return { ...leg, status: 'pending', eventScore: `${score.home}:${score.away}` };
      won = score.home === Number(pick[1]) && score.away === Number(pick[2]);
    } else return { ...leg, status: 'pending', eventScore: `${score.home}:${score.away}`, checkNote: 'This market needs bookmaker settlement details.' };
    return { ...leg, status: won ? 'won' : 'lost', eventScore: `${score.home}:${score.away}`, checkedAt: new Date(now()).toISOString() };
  }

  async function check(code, stakeCents) {
    const ticket = await inspect(code);
    const resolved = await Promise.all(ticket.legs.map(async leg => {
      try {
        const event = await request('factsCenter/event', { eventId: leg.eventId });
        return resolveLeg(leg, event);
      } catch { return { ...leg, status: 'pending', checkNote: 'Result feed is not currently available.' }; }
    }));
    const allSettled = resolved.length > 0 && resolved.every(leg => ['won', 'lost'].includes(leg.status));
    const trustedStatus = ['won', 'lost', 'void'].includes(ticket.status) ? ticket.status : null;
    const confirmedStatus = trustedStatus && (trustedStatus !== 'won' || ticket.payout != null) ? trustedStatus : null;
    const allWon = allSettled && resolved.every(leg => leg.status === 'won');
    const status = confirmedStatus || (resolved.some(leg => leg.status === 'lost') ? 'lost'
      : allWon && ticket.payout != null ? 'won' : 'pending');
    const payout = status === 'won' ? ticket.payout : status === 'void' ? stakeCents : 0;
    return { ...ticket, legs: resolved, status, payout, checkedAt: new Date(now()).toISOString(),
      settlementSource: ticket.status ? 'SportyBet booking response' : 'SportyBet final event scores',
      settlementNote: status === 'pending' ? allWon
        ? 'Games appear to have won, but SportyBet did not return the confirmed payout. Check the settled ticket in SportyBet and enter its gross payout to finalize net profit.'
        : 'Waiting for final event results or bookmaker settlement details for unsupported markets.' : null };
  }

  // One sport failing upstream must not take the whole board down.
  async function sportCatalogs(sportNames, live, hours) {
    const settled = await Promise.allSettled(sportNames.map(sport => catalog(sport, live, hours)));
    const errors = settled.flatMap((result, i) => result.status === 'rejected'
      ? [`${sportNames[i]} unavailable`] : []);
    if (errors.length === settled.length) throw settled[0].reason;
    return { events: settled.flatMap(r => r.status === 'fulfilled' ? r.value : []), errors };
  }

  async function daily(date) {
    const until = Date.parse(`${date}T23:00:00.000Z`);
    const hours = Math.max(48, Math.min(720, Math.ceil((until - now()) / hour)));
    const { events: catalogsForDay, errors } = await sportCatalogs(['soccer', 'basketball'], false, hours);
    const fixtures = catalogsForDay.filter(event => !event.banned && Number(event.status) === 0
      && Number(event.estimateStartTime) > now()
      && new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Lagos' }).format(new Date(Number(event.estimateStartTime))) === date
      && (event.markets || []).some(market => !market.banned && Number(market.status) === 0
        && (market.outcomes || []).some(outcome => Number(outcome.isActive) === 1 && Number(outcome.odds) > 1)))
      .map(event => {
        const sport = event.sport?.id === sports.basketball ? 'basketball' : 'soccer';
        const tournament = event.sport?.category?.tournament || {};
        const country = event.sport?.category?.name || null;
        const league = tournament.name || event.sport?.category?.name || 'Other';
        const slug = sport === 'basketball'
          ? (/wnba/i.test(league) ? 'wnba' : /women|womens/i.test(league) ? 'womens-college-basketball' : /ncaa|college|mens/i.test(league) ? 'mens-college-basketball' : 'nba')
          : null;
        return {
          id: `sportybet:${event.eventId}`, providerId: event.eventId, provider: 'sportybet', sport,
          league, leagueId: String(tournament.id || league), country, leagueSlug: slug,
          home: event.homeTeamName, away: event.awayTeamName,
          homeId: String(event.homeTeamId), awayId: String(event.awayTeamId),
          kickoff: new Date(Number(event.estimateStartTime)).toISOString(), state: 'pre', status: 'Scheduled',
          homeScore: null, awayScore: null, neutralSite: false,
          sourceUrl: `https://www.sportybet.com/ng/`,
        };
      });
    return { date, fixtures, errors, source: 'SportyBet available fixtures', fetchedAt: new Date(now()).toISOString(), timezone: 'Africa/Lagos' };
  }

  async function live() {
    const { events: catalogsForSport, errors } = await sportCatalogs(Object.keys(sports), true);
    const fixtures = catalogsForSport.filter(event => event?.eventId && !event.banned
      && Number(event.status) === 1 && !/^(?:not start|scheduled|finished|ft|ended)$/i.test(String(event.matchStatus || '').trim())
      && Number.isFinite(Number(event.estimateStartTime)) && event.homeTeamName && event.awayTeamName)
      .map(event => {
        const sport = event.sport?.id === sports.basketball ? 'basketball' : 'soccer';
        const tournament = event.sport?.category?.tournament || {};
        const country = event.sport?.category?.name || null;
        // gameScore contains period totals, not necessarily the match score.
        const score = /^\s*(\d+)\s*[:\-]\s*(\d+)\s*$/.exec(String(event.setScore || ''));
        const matchStatus = String(event.matchStatus || event.period || 'Live');
        const phaseNames = { H1: '1st half', H2: '2nd half', HT: 'Half-time', ET: 'Extra time', FT: 'Finished' };
        const phase = phaseNames[matchStatus.toUpperCase()] || matchStatus;
        const clock = String(event.playedSeconds ?? event.gameTime ?? '').trim();
        const winner = (event.markets || []).find(market => String(market.id) === '1' && Number(market.product) === 1
          && Number(market.status) === 0 && market.banned !== true);
        const odds = Object.fromEntries((winner?.outcomes || []).filter(outcome => Number(outcome.isActive) === 1
          && Number(outcome.odds) > 1).map(outcome => [String(outcome.desc).toLowerCase(), Number(outcome.odds)]));
        const implied = ['home', 'draw', 'away'].map(key => odds[key] ? 1 / odds[key] : 0);
        const impliedTotal = implied.reduce((sum, value) => sum + value, 0);
        return {
          id: `sportybet:${event.eventId}`, providerId: event.eventId, provider: 'sportybet', sport,
          league: tournament.name || event.sport?.category?.name || 'Other',
          leagueId: String(tournament.id || event.sport?.category?.id || 'other'), country, leagueSlug: null,
          home: event.homeTeamName, away: event.awayTeamName,
          homeId: String(event.homeTeamId || ''), awayId: String(event.awayTeamId || ''),
          kickoff: new Date(Number(event.estimateStartTime)).toISOString(), state: 'in',
          status: clock ? `${phase} · ${clock}` : phase, clock, period: matchStatus,
          homeScore: score ? Number(score[1]) : null, awayScore: score ? Number(score[2]) : null,
          periodRemaining: event.remainingTimeInPeriod || null,
          bookmakerOutcomes: sport === 'soccer' && implied.every(v => v > 0) ? { home: implied[0] / impliedTotal * 100, draw: implied[1] / impliedTotal * 100,
            away: implied[2] / impliedTotal * 100, odds } : null,
          neutralSite: false, regulationComplete: false,
          sourceUrl: 'https://www.sportybet.com/ng/',
        };
      });
    return { date: new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Lagos' }).format(new Date(now())),
      fixtures, errors, source: 'SportyBet live fixtures', fetchedAt: new Date(now()).toISOString(), timezone: 'Africa/Lagos' };
  }

  return { book, daily, live, liveOdds, inspect, check, shareSelections,
    catalogue: catalog,
    event: eventId => request('factsCenter/event', { eventId }),
    upstreamCalls: () => upstreamCalls };
}

// One honest access probe, at Franklin's order on 2026-12-20: a single
// call shaped exactly like the first page of the soccer catalogue the
// booking flow itself would request, reporting SportyBet's raw answer
// (HTTP status, bizCode, message) instead of throwing. No login, no
// session, no retry — the route caches the result across instances so
// production can never turn this into hammering, whatever the answer is.
export async function probeSportyBetAccess({ fetcher = fetch, now = Date.now } = {}) {
  const url = new URL('factsCenter/pcUpcomingEvents', baseUrl);
  url.search = new URLSearchParams({ sportId: sports.soccer, marketId: '1',
    pageSize, pageNum: 1, todayGames: false, timeline: 48 });
  const checkedAt = new Date(now()).toISOString();
  let response, body;
  try {
    response = await fetcher(url, { redirect: 'error', signal: AbortSignal.timeout(12000),
      headers: { Accept: 'application/json', 'Content-Type': 'application/json', 'Current-Country': 'NG' } });
    body = await response.json().catch(() => null);
  } catch (error) {
    return { checkedAt, reachable: false, rateLimited: false, httpStatus: response?.status ?? null,
      bizCode: null, message: `Request failed before an answer: ${error.name}${error.cause?.code ? ' ' + error.cause.code : ''}`,
      fixtures: null, totalNum: null };
  }
  const bizCode = body?.bizCode ?? null;
  const events = Array.isArray(body?.data?.tournaments)
    ? body.data.tournaments.reduce((sum, t) => sum + (Array.isArray(t?.events) ? t.events.length : 0), 0)
    : null;
  return { checkedAt,
    reachable: Boolean(response.ok && bizCode === 10000 && body?.data),
    rateLimited: bizCode === 19411 || response.status === 429,
    httpStatus: response.status, bizCode,
    message: String(body?.message || '').slice(0, 300),
    fixtures: events,
    totalNum: Number.isFinite(Number(body?.data?.totalNum)) ? Number(body.data.totalNum) : null };
}
