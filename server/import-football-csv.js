// Football-Data CSV -> normalized games on stdout; no credentials or network.
import fs from 'node:fs/promises';
export function parseFootballCSV(text) {
  const rows = text.trim().split(/\r?\n/).map(line => line.split(','));
  const header = rows.shift();
  return rows.map(values => Object.fromEntries(header.map((h, i) => [h, values[i]])))
    .filter(r => r.Date && /^\d+$/.test(r.FTHG) && /^\d+$/.test(r.FTAG))
    .map(r => { const [day, month, year] = r.Date.split('/'); return {
      id: `${r.Div}:${r.Date}:${r.HomeTeam}:${r.AwayTeam}`, leagueId: r.Div, sport: 'soccer',
      homeId: r.HomeTeam, awayId: r.AwayTeam, home: r.HomeTeam, away: r.AwayTeam,
      // Date-only cutoff deliberately excludes all same-day games, conservatively.
      kickoff: `${year.length === 2 ? '20' + year : year}-${month}-${day}T00:00:00Z`,
      status: 'FT', homeScore: Number(r.FTHG), awayScore: Number(r.FTAG),
    }; });
}
if (process.argv[1]?.endsWith('import-football-csv.js')) {
  if (!process.argv[2]) throw new Error('Usage: node server/import-football-csv.js input.csv');
  process.stdout.write(JSON.stringify(parseFootballCSV(await fs.readFile(process.argv[2], 'utf8'))));
}
