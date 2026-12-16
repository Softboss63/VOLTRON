const emptyLiveStats = () => ({ possession: null, shots: null, shotsOnTarget: null, corners: null,
  yellowCards: null, redCards: null, fouls: null, fieldGoals: null, freeThrows: null,
  freeThrowAttempts: null, rebounds: null, offensiveRebounds: null, turnovers: null });
export function liveSnapshot(fixture, fetchedAt = fixture.observedAt) {
  const rawPeriod = String(fixture.period || '').toUpperCase();
  let period = Number(rawPeriod.match(/\d+/)?.[0]);
  const time = /^(\d+)(?::(\d+))?$/.exec(fixture.clock || '');
  const totalSeconds = time && Number(time[2] || 0) < 60
    ? (time[2] == null ? Number(time[1]) : Number(time[1]) * 60 + Number(time[2])) : null;
  let clock = '';
  let format = null;
  let clockWarning = '';
  if (fixture.sport === 'soccer') {
    period = ({ H1: 1, H2: 2, HT: 1 })[rawPeriod] || period;
    clock = totalSeconds == null ? '' : String(Math.floor(totalSeconds / 60));
    const end = period === 1 ? 45 : 90;
    if (Number(clock) > end) clock = end + '+' + (Number(clock) - end);
    if (rawPeriod === 'ET' || /extra.?time|penalt/i.test(fixture.status)) clockWarning = 'Extra time is not modeled by the regulation-time forecast.';
  } else {
    const league = fixture.league.toLowerCase();
    format = /\bnba\b/.test(league) ? { periods: 4, clock: 720 }
      : /ncaa|college|university/i.test(league) && /\bmen/i.test(league) ? { periods: 2, clock: 1200 }
        : { periods: 4, clock: 600 };
    if (!/\bnba\b|wnba|nbl|ncaa|college|university|euro|basketball|fiba/i.test(league)) {
      clockWarning = 'A 4 × 10-minute basketball period format is assumed for this competition.';
    }
    if (rawPeriod === 'HT') {
      period = format.periods / 2;
      clock = '0:00';
    } else if (/^OT|overtime/i.test(rawPeriod)) {
      clockWarning = 'Overtime is not modeled.';
    } else if (/^\d+:\d{2}$/.test(fixture.periodRemaining || '')) {
      clock = fixture.periodRemaining;
    } else if (Number.isInteger(period) && totalSeconds != null) {
      const elapsedInPeriod = totalSeconds - (period - 1) * format.clock;
      if (elapsedInPeriod >= 0 && elapsedInPeriod <= format.clock) {
        const remaining = Math.max(0, format.clock - elapsedInPeriod);
        clock = `${Math.floor(remaining / 60)}:${String(remaining % 60).padStart(2, '0')}`;
      }
    }
  }
  const modelFixture = { ...fixture, period, clock,
    leagueSlug: format?.clock === 720 ? 'nba' : fixture.leagueSlug,
    status: rawPeriod === 'HT' ? 'Half-time' : fixture.status,
    regulationComplete: !clockWarning.startsWith('Extra time') };
  return { fixture: modelFixture, fetchedAt, format,
    stats: { home: emptyLiveStats(), away: emptyLiveStats() }, events: [], players: [], leaders: [], injuries: [],
    warnings: ['No matching live box score. Unavailable stats do not affect the model.', ...(clockWarning ? [clockWarning] : [])],
    source: 'SportyBet live score and clock', injuryCoverage: false };
}
