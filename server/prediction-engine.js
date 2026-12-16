import { soccerPrediction } from './soccer-model.js';
import { basketballPrediction } from './basketball-model.js';

export function normalizeGame(e, sport) {
  return { id: String(e.idEvent), sport, leagueId: String(e.idLeague || ''),
    homeId: String(e.idHomeTeam), awayId: String(e.idAwayTeam),
    kickoff: `${e.dateEvent}T${e.strTime || '00:00:00'}Z`, status: ['Match Finished', 'AOT', 'After Over Time'].includes(e.strStatus) ? 'FT' : e.strStatus,
    homeScore: e.intHomeScore == null || e.intHomeScore === '' ? null : Number(e.intHomeScore),
    awayScore: e.intAwayScore == null || e.intAwayScore === '' ? null : Number(e.intAwayScore) };
}
export function predict(fixture, homeResults, awayResults, leagueResults = []) {
  const games = [...leagueResults, ...homeResults, ...awayResults].map(e => normalizeGame(e, fixture.sport));
  return (fixture.sport === 'soccer' ? soccerPrediction : basketballPrediction)(fixture, games);
}
