// Editorial featured selections, not an official worldwide ranking.
const entry = (name, ...aliases) => ({ name, aliases: [name, ...aliases] });
export const featured = {
  soccer: [
    entry('English Premier League'),
    entry('La Liga', 'Spanish La Liga'),
    entry('Serie A', 'Italian Serie A'),
    entry('Bundesliga', 'German Bundesliga'),
    entry('Ligue 1', 'French Ligue 1'),
    entry('UEFA Champions League'),
    entry('UEFA Europa League'),
    entry('UEFA Conference League', 'UEFA Europa Conference League'),
    entry('FIFA World Cup'),
    entry('UEFA European Championship', 'UEFA Euro', 'UEFA European Championships'),
    entry('Copa América', 'Copa America'),
    entry('Africa Cup of Nations', 'African Cup of Nations'),
    entry('Copa Libertadores', 'CONMEBOL Libertadores'),
    entry('FIFA Club World Cup'),
    entry('Primeira Liga', 'Portuguese Primeira Liga'),
    entry('Eredivisie', 'Dutch Eredivisie'),
    entry('Brazilian Série A', 'Brazilian Serie A', 'Campeonato Brasileiro Série A'),
    entry('Argentine Primera División', 'Argentinian Primera Division', 'Argentine Primera Division'),
    entry('Major League Soccer', 'American Major League Soccer', 'MLS'),
    entry('Saudi Pro League', 'Saudi Professional League'),
  ],
  basketball: [
    entry('NBA'), entry('WNBA'), entry('EuroLeague', 'Euroleague Basketball'),
    entry('EuroCup', 'EuroCup Basketball'), entry('Basketball Champions League', 'FIBA Basketball Champions League'),
    entry('Liga ACB', 'Spanish Liga ACB', 'Spanish ACB'),
    entry('Turkish Basketball Super League', 'Turkish BSL'),
    entry('Greek Basket League', 'Greek A1'),
    entry('Italian Lega Basket Serie A', 'Lega Basket Serie A', 'Italian Serie A'),
    entry('German Basketball Bundesliga', 'Basketball Bundesliga', 'German BBL'),
    entry('French Pro A', 'LNB Pro A', 'French LNB'),
    entry('ABA League', 'Adriatic ABA League'), entry('VTB United League'),
    entry('Australian NBL'), entry('Chinese CBA', 'Chinese Basketball Association'),
    entry('NCAA Men', 'NCAA Division I Basketball', 'NCAA Basketball'),
    entry('NCAA Women', 'NCAA Womens Basketball'),
    entry('FIBA Basketball World Cup'), entry('FIBA EuroBasket', 'EuroBasket'),
    entry('Olympic Basketball', 'Summer Olympics Basketball', 'Olympics Basketball'),
  ],
};
const normalize = value => String(value || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]/g, '');
export function featuredCompetition(sport, league, leagueId, country) {
  const normalizedLeague = normalize(league);
  if (sport === 'soccer' && normalizedLeague === 'premierleague') {
    const normalizedId = normalize(leagueId);
    const normalizedCountry = normalize(country);
    const isEnglishPremierLeague = normalizedId === 'srtournament17' || normalizedId === 'eng1'
      || ['england', 'english'].includes(normalizedCountry);
    return isEnglishPremierLeague ? featured.soccer.find(item => item.name === 'English Premier League') : undefined;
  }
  return featured[sport]?.find(c => c.aliases.some(alias => normalize(alias) === normalizedLeague));
}
