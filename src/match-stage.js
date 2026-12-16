export function matchStage(fixture, now = Date.now()) {
  if (fixture.state === 'in') return 'in';
  if (fixture.state === 'post') return 'post';
  if (fixture.state === 'pre' && Date.parse(fixture.kickoff) > now) return 'pre';
  return 'waiting';
}
