import { predictInPlay } from './inplay-model.js';
import { liveSnapshot } from './sporty-live.js';
import { bookableLiveMarkets } from './sportybet.js';

// Booking suggestion rules (owner-defined):
// 1. No straight home/away win selections.
// 2. Other markets are allowed (draw, double chance, totals, BTTS,
//    correct score, handicaps/spreads, and similar).
// 3. Multiple games can be on one ticket (multi-leg acca, one leg per game).
// 4. Minimum combined odds for the ticket is 3.00.
// 5. Never mix pre-match games with live games on the same ticket.
export const BOOKING_RULES = Object.freeze({
  minLegs: 5,
  maxLegs: 8,
  minCombinedOdds: 3,
});

const STRAIGHT_WIN_KEYS = new Set(['home_win', 'away_win', 'home', 'away']);

export function marketKey(id) {
  return String(id || '').split(':').at(-1).toLowerCase();
}

export function isStraightWinMarket(id) {
  return STRAIGHT_WIN_KEYS.has(marketKey(id));
}

export const pickKind = pick => pick?.kind === 'live' ? 'live' : 'prematch';
export const isMixedTicket = picks => new Set((picks || []).map(pickKind)).size > 1;

export function combinedOdds(selections) {
  if (!Array.isArray(selections) || !selections.length) return null;
  let product = 1;
  for (const selection of selections) {
    const odds = Number(selection?.odds);
    if (!Number.isFinite(odds) || odds <= 1) return null;
    product *= odds;
  }
  return product;
}

export function rankLegs(board, predictions, kind, now = Date.now()) {
  const picks = [];
  const live = kind === 'live';
  const age = now - Date.parse(board.fetchedAt);
  if (!(age >= 0 && age <= 60000)) return [];
  for (const f of board.fixtures) {
    if (live ? f.state !== 'in' : f.state !== 'pre' || !(Date.parse(f.kickoff) > now + 60000)) continue;
    const saved = predictions[f.id];
    const prediction = live ? predictInPlay(liveSnapshot(f, board.fetchedAt), saved, now) : saved;
    if (prediction?.state !== 'ready') continue;
    const markets = live ? bookableLiveMarkets(f, prediction) : prediction.markets;
    for (const m of markets) {
      if (isStraightWinMarket(m.id)) continue;
      if (!Number.isFinite(m.probability) || m.probability < 70 || m.probability >= 100 || m.settled) continue;
      picks.push({ id: m.id, label: m.label, probability: m.probability, line: m.line, kind,
        fixtureId: f.id, sport: f.sport, home: f.home, away: f.away, kickoff: f.kickoff,
        observedAt: board.fetchedAt });
    }
  }
  return picks.sort((a, b) => b.probability - a.probability || a.kickoff.localeCompare(b.kickoff));
}

// Keep the old name as an alias so existing tests keep passing.
export const rankSingles = rankLegs;

// Pick the best-probability leg per fixture from the ranked list,
// excluding any fixture or market option already used across today's tickets.
export function selectLegs(rankedLegs, bookedFixtures, bookedOptions, minLegs = 5, maxLegs = 5) {
  const usedFixtures = new Set(bookedFixtures);
  const usedOptions = new Set(bookedOptions);
  const chosen = [];
  for (const pick of rankedLegs) {
    if (chosen.length >= maxLegs) break;
    // Rule 5: a ticket is pre-match only or live only, never mixed. The
    // first chosen leg locks the kind for the whole ticket.
    if (chosen.length && pickKind(pick) !== pickKind(chosen[0])) continue;
    // Rule 1: never suggest a straight home/away win.
    if (isStraightWinMarket(pick.id)) continue;
    // One leg per fixture per ticket (multiple games per ticket is allowed).
    if (chosen.some(p => p.fixtureId === pick.fixtureId)) continue;
    // No fixture already on another ticket today.
    if (usedFixtures.has(pick.fixtureId)) continue;
    // No market option already used on another ticket today.
    const option = marketOption(pick.id);
    if (usedOptions.has(option)) continue;
    chosen.push(pick);
  }
  return chosen.length >= minLegs ? chosen : [];
}

// Stable option key: fixture + market to prevent exact duplicates across tickets.
// e.g. "sportybet:sr:match:12345:home_win" → full id (fixture+market is already unique)
// We block re-using the same fixture on a different ticket (handled separately)
// and the same market option ON THE SAME fixture across tickets.
export function marketOption(id) {
  // The last segment is the market key (home_win, under3.5, etc.)
  // We track it scoped to its fixture so "home_win on Arsenal" and
  // "home_win on Chelsea" are independent.
  return id; // full id is the unique key
}

// Try to book a multi-leg acca. Drops unavailable legs one at a time (422),
// re-selects from the remaining pool, and adds games (up to maxLegs) until
// the verified combined odds reach the minimum. A ticket below the minimum
// combined odds is discarded, never suggested. Returns
// { code, expires, selections, combinedOdds } or null.
export async function verifyAcca(rankedLegs, booking, active, bookedFixtures, bookedOptions,
  { minLegs = BOOKING_RULES.minLegs, maxLegs = BOOKING_RULES.maxLegs,
    minCombinedOdds = BOOKING_RULES.minCombinedOdds, now = Date.now } = {}) {
  // Build initial candidate pool: best leg per fixture, deduplicated,
  // with straight home/away win markets removed.
  let pool = dedupByFixture(rankedLegs.filter(p => !isStraightWinMarket(p.id)));
  const rejected = new Set(); // fixture IDs that SportyBet rejected
  let targetLegs = minLegs;

  for (let attempt = 0; attempt < 25; attempt++) {
    if (!await active()) return null;
    const eligible = pool.filter(p => !rejected.has(p.fixtureId));
    const legs = selectLegs(eligible, bookedFixtures, bookedOptions, targetLegs, targetLegs);
    if (legs.length < targetLegs) return null;

    // Enforce deadline: all legs must still be open.
    const now_ = now();
    const valid = legs.filter(p => {
      const deadline = p.kind === 'live' ? Date.parse(p.observedAt) + 90000 : Date.parse(p.kickoff);
      return deadline > now_;
    });
    if (valid.length < targetLegs || isMixedTicket(valid)) return null;

    try {
      const slip = await booking.book(valid);
      const minExpiry = Math.min(slip.expiresAt, ...valid.map(p =>
        p.kind === 'live' ? Date.parse(p.observedAt) + 90000 : Date.parse(p.kickoff)));
      if (!(minExpiry > now())) continue;
      // Verify all selections came back correctly.
      if (slip.selections.length !== valid.length) continue;
      const selections = valid.map((pick, i) => ({ ...pick, odds: slip.selections[i]?.odds ?? null }));
      const combined = combinedOdds(selections);
      // Rule 4: minimum combined odds is 3.00. Fail closed on missing odds.
      if (combined === null) return null;
      if (combined < minCombinedOdds) {
        // Rule 3: add another game to the ticket and re-verify, if allowed.
        if (targetLegs < maxLegs) { targetLegs++; continue; }
        return null;
      }
      return { code: slip.code, expires: minExpiry, selections, combinedOdds: combined };
    } catch (error) {
      if (error.status !== 422) throw error;
      // SportyBet rejected the slip. Find which leg caused it by binary probe.
      const bad = await findRejectedLeg(valid, booking, now);
      if (bad) rejected.add(bad.fixtureId);
      else return null; // cannot isolate — give up
    }
  }
  return null;
}

// Probe: try each leg individually to find the one SportyBet rejects.
async function findRejectedLeg(legs, booking, now) {
  for (const leg of legs) {
    const deadline = leg.kind === 'live' ? Date.parse(leg.observedAt) + 90000 : Date.parse(leg.kickoff);
    if (deadline <= now()) continue;
    try { await booking.book([leg]); }
    catch (e) { if (e.status === 422) return leg; }
  }
  return null;
}

function dedupByFixture(picks) {
  const seen = new Set();
  return picks.filter(p => seen.has(p.fixtureId) ? false : (seen.add(p.fixtureId), true));
}

// Legacy single-pick verifier kept for tests.
export async function verifyBest(picks, booking, active, now = Date.now) {
  for (const pick of picks.slice(0, 8)) {
    if (!await active()) return null;
    const deadline = pick.kind === 'live' ? Date.parse(pick.observedAt) + 90000 : Date.parse(pick.kickoff);
    if (deadline <= now()) continue;
    try {
      const slip = await booking.book([pick]);
      const expires = Math.min(slip.expiresAt, deadline);
      if (!(expires > now()) || slip.selections[0]?.id !== pick.id) continue;
      return { code: slip.code, expires, selection: { ...pick, odds: slip.selections[0].odds } };
    } catch (error) {
      if (error.status !== 422) throw error;
    }
  }
  return null;
}

export function messageFor({ selections, code, stake, expires_at }) {
  const legs = Array.isArray(selections) ? selections : [selections];
  const until = new Date(expires_at).toLocaleString('en-GB', { timeZone: 'Africa/Lagos', dateStyle: 'short', timeStyle: 'medium' });
  const lines = [
    'Voltron · ' + (legs[0]?.kind === 'live' ? 'Live' : 'Pre-match') + ' acca (' + legs.length + ' legs)',
    ...legs.map(s => `${s.home} vs ${s.away} · ${s.label} (${s.probability.toFixed(1)}%)`),
    ...(combinedOdds(legs) ? ['Combined odds: ' + combinedOdds(legs).toFixed(2)] : []),
    'SportyBet code: ' + code,
    'Suggested stake: ₦' + (stake / 100).toFixed(2),
    'Review by ' + until + ' WAT. Check current odds. No bet placed.',
  ];
  return lines.join('\n');
}
