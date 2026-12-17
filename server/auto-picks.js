import { predictInPlay } from './inplay-model.js';
import { liveSnapshot } from './sporty-live.js';
import { bookableLiveMarkets } from './sportybet.js';

export function rankSingles(board, predictions, kind, now = Date.now()) {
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
      if (!Number.isFinite(m.probability) || m.probability < 70 || m.probability >= 100 || m.settled) continue;
      picks.push({ id: m.id, label: m.label, probability: m.probability, line: m.line, kind,
        fixtureId: f.id, sport: f.sport, home: f.home, away: f.away, kickoff: f.kickoff,
        observedAt: board.fetchedAt });
    }
  }
  return picks.sort((a, b) => b.probability - a.probability || a.kickoff.localeCompare(b.kickoff));
}

export async function verifyBest(picks, booking, active, now = Date.now) {
  // Bound upstream traffic. Only move on to another market if this one is unavailable.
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

export function messageFor({ selection, code, stake, expires_at }) {
  const until = new Date(expires_at).toLocaleString('en-GB', { timeZone: 'Africa/Lagos', dateStyle: 'short', timeStyle: 'medium' });
  return ['Voltron · ' + (selection.kind === 'live' ? 'Live' : 'Pre-match'),
    selection.home + ' vs ' + selection.away + ' · ' + selection.label,
    'SportyBet code: ' + code, 'Suggested stake: ₦' + (stake / 100).toFixed(2),
    'Review by ' + until + ' WAT. Check current odds. No bet placed.'].join('\n');
}
