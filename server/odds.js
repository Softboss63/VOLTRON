// Only pass a complete set of mutually exclusive, exhaustive outcomes from
// one bookmaker, timestamp, line and settlement period (never double chances).
export function fairMarket(decimalOdds) {
  if (!Array.isArray(decimalOdds) || decimalOdds.length < 2 || decimalOdds.some(o => !Number.isFinite(o) || o <= 1)) throw new Error('Invalid complete decimal-odds market');
  const implied = decimalOdds.map(o => 1 / o);
  const sum = implied.reduce((a, b) => a + b, 0);
  return { overround: sum - 1, probabilities: implied.map(p => p / sum) };
}
export function expectedReturn(probability, decimalOdds) {
  if (!Number.isFinite(probability) || probability < 0 || probability > 1 || !Number.isFinite(decimalOdds) || decimalOdds <= 1) throw new Error('Invalid probability or odds');
  return probability * decimalOdds - 1;
}
