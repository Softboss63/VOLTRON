// A game that kicked off more than six hours ago can't still be in play,
// whatever state a stale saved board claims for it. The server retires
// those from the live board (server/boards.js, same limit); this keeps
// the page honest even if a cached board slips through.
export function matchStage(fixture, now = Date.now()) {
  if (fixture.state === 'in' && now - Date.parse(fixture.kickoff) <= 6 * 3600000) return 'in';
  if (fixture.state === 'post') return 'post';
  if (fixture.state === 'pre' && Date.parse(fixture.kickoff) > now) return 'pre';
  return 'waiting';
}
