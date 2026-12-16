import { normalizeEvent } from './live-feed.js';

const number = value => {
  if (value == null || String(value).trim() === '') return null;
  const n = Number(String(value).replace('%', ''));
  return Number.isFinite(n) && n >= 0 ? n : null;
};
function statsFor(team, sport) {
  const raw = Object.fromEntries((team?.statistics || []).map(s => [s.name, s.displayValue ?? s.value]));
  const get = name => number(raw[name]);
  if (sport === 'soccer') return { possession: get('possessionPct'), shots: get('totalShots'), shotsOnTarget: get('shotsOnTarget'),
    corners: get('wonCorners'), yellowCards: get('yellowCards'), redCards: get('redCards'), fouls: get('foulsCommitted') };
  const pair = name => /^(\d+)-(\d+)$/.exec(raw[name] || '');
  const fg = pair('fieldGoalsMade-fieldGoalsAttempted'), ft = pair('freeThrowsMade-freeThrowsAttempted');
  return { shots: fg ? Number(fg[2]) : null, fieldGoals: fg ? Number(fg[1]) : null,
    freeThrows: ft ? Number(ft[1]) : null, freeThrowAttempts: ft ? Number(ft[2]) : null,
    offensiveRebounds: get('offensiveRebounds'), rebounds: get('totalRebounds'), turnovers: get('totalTurnovers') ?? get('turnovers'), fouls: get('fouls') };
}

function soccerPlayers(rosters) {
  return (rosters || []).flatMap(group => (group.roster || []).flatMap(player => {
    if (!player.athlete?.id || !group.team?.id) return [];
    const onTarget = player.stats?.find(stat => stat.name === 'shotsOnTarget');
    return [{
      id: String(player.athlete.id), teamId: String(group.team.id), name: player.athlete.displayName || '',
      played: player.starter === true || player.subbedIn === true,
      subbedOut: player.subbedOut === true, shotsOnTarget: number(onTarget?.value ?? onTarget?.displayValue),
    }];
  }));
}

function matchEvents(source) {
  const events = new Map();
  for (const event of source) {
    if (event.shootout) continue;
    const type = event.type?.type || '';
    const text = event.type?.text || '';
    const secondYellow = /(?:second|2nd).*yellow|yellow.*red/i.test(type + ' ' + text);
    const kind = event.scoringPlay || type === 'goal' ? 'goal'
      : secondYellow ? 'yellow-red-card'
      : event.redCard || /red.card/i.test(type) ? 'red-card'
      : event.yellowCard || /yellow.card/i.test(type) ? 'yellow-card' : type;
    if (!['goal', 'red-card', 'yellow-card', 'yellow-red-card', 'substitution'].includes(kind)) continue;
    const player = event.participants?.[0]?.athlete;
    const replaced = kind === 'substitution' ? event.participants?.[1]?.athlete : null;
    const minute = event.clock?.displayValue || '';
    const teamId = String(event.team?.id || '');
    const id = String(event.id || [kind, minute, teamId, player?.id || player?.displayName, replaced?.id || replaced?.displayName].join(':'));
    events.set(id, {
      id, kind, minute, teamId, player: player?.displayName || '', playerId: String(player?.id || ''),
      replaced: replaced?.displayName || '', replacedId: String(replaced?.id || ''),
      ownGoal: event.ownGoal === true || /own.goal/i.test(type + ' ' + text),
      offField: /\b(?:bench|manager|coach|staff)\b/i.test(event.text || ''),
      injuryRelated: kind === 'substitution' && /(?:because of|due to) an? injur/i.test(event.text || ''),
    });
  }
  return [...events.values()];
}

export function normalizeLiveSummary(data, fixture, fetchedAt = new Date().toISOString()) {
  const competition = data.header?.competitions?.[0];
  if (!competition || String(competition.id) !== fixture.providerId) throw new Error('Live summary does not match this fixture.');
  const event = { id: competition.id, date: competition.date || fixture.kickoff, competitions: [competition], links: data.header.links };
  const current = normalizeEvent(event, fixture.sport, fixture);
  if (!current || current.homeId !== fixture.homeId || current.awayId !== fixture.awayId) throw new Error('Live summary team identities do not match.');
  const stats = Object.fromEntries(['home', 'away'].map(side => [side, statsFor(data.boxscore?.teams?.find(t => String(t.team?.id) === current[`${side}Id`]), fixture.sport)]));
  const warnings = [];
  if (fixture.sport === 'soccer') {
    const sum = (stats.home.possession ?? 0) + (stats.away.possession ?? 0);
    if ([stats.home.possession, stats.away.possession].some(value => value === null || value > 100) || sum < 95 || sum > 105) {
      stats.home.possession = stats.away.possession = null;
      if (stats.home.shots === 0 && stats.away.shots === 0 && (current.homeScore + current.awayScore > 0 || Number.parseInt(current.clock) >= 10)) {
        for (const side of ['home', 'away']) for (const key of Object.keys(stats[side])) {
          if (stats[side][key] === 0) stats[side][key] = null;
        }
        warnings.push('The feed contains placeholder zeroes. Missing statistics are not treated as real zeroes.');
      }
    }
    for (const side of ['home', 'away']) {
      const s = stats[side];
      if (s.shots != null && s.shotsOnTarget > s.shots) { s.shots = s.shotsOnTarget = null; warnings.push('Inconsistent shot counts were excluded.'); }
    }
  }
  const events = fixture.sport === 'soccer' ? matchEvents(data.keyEvents?.length ? data.keyEvents : competition.details || []) : [];
  const injuries = (data.injuries || []).flatMap(group => (group.injuries || []).map(i => ({
    team: group.team?.displayName, player: i.athlete?.displayName, status: i.status, reportedAt: i.date, detail: i.details?.type || '', kind: 'team report',
  })));
  for (const comment of data.commentary || []) {
    if (!/injur(?:y|ed)/i.test(comment.text || '') || /injury.time/i.test(comment.text)) continue;
    const minute = comment.time?.displayValue || comment.play?.clock?.displayValue || '';
    injuries.push({ kind: 'match report', minute, detail: String(comment.text).slice(0, 220) });
    // Only an explicit injury substitution or matching structured substitution can confirm a departure.
    if (!/(?:because of|due to) an? injur/i.test(comment.text)) continue;
    const samePlay = events.find(event => event.kind === 'substitution' && (
      event.id === String(comment.play?.id) ||
      (minute && minute === event.minute && event.replaced && comment.text.includes(`${event.replaced} because of an injury`))
    ));
    if (samePlay) samePlay.injuryRelated = true;
  }
  const leaders = (data.boxscore?.players || []).flatMap(group => {
    const table = group.statistics?.find(s => s.labels?.includes('PTS'));
    const pointIndex = table?.labels.indexOf('PTS');
    return (table?.athletes || []).map(a => ({ player: a.athlete?.displayName, teamId: String(group.team?.id), points: number(a.stats?.[pointIndex]) }))
      .filter(a => a.points != null).sort((a, b) => b.points - a.points).slice(0, 2);
  });
  return { fixture: { ...fixture, ...current }, fetchedAt, stats, events, injuries: injuries.slice(-12), leaders,
    players: fixture.sport === 'soccer' ? soccerPlayers(data.rosters) : [],
    injuryCoverage: Array.isArray(data.injuries) || Array.isArray(data.commentary),
    format: data.format?.regulation || null, warnings,
    source: 'ESPN live summary', sourceUrl: fixture.sourceUrl };
}
