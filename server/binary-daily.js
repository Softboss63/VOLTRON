// Daily organisation of settled trader records. Franklin asked for the
// profit loss ratio for the past week and for the data organised daily
// on 2026 12 29. Days are Lagos calendar days by settlement time.
export const DAILY_PAYOUT = 0.8;
const DAY_MS = 86400000;
const lagosParts = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Africa/Lagos', year: 'numeric', month: '2-digit', day: '2-digit',
});

export function lagosDateKey(value) {
  const ms = value instanceof Date ? value.getTime()
    : typeof value === 'number' ? value : Date.parse(value);
  if (!Number.isFinite(ms)) return null;
  const parts = Object.fromEntries(lagosParts.formatToParts(new Date(ms))
    .map(p => [p.type, p.value]));
  return `${parts.year}-${parts.month}-${parts.day}`;
}

const round2 = value => Number(value.toFixed(2));

export function dailyTally(rows = []) {
  const won = rows.filter(r => r.result === 'won').length;
  const lost = rows.filter(r => r.result === 'lost').length;
  const draws = rows.filter(r => r.result === 'draw').length;
  const grossProfitUnits = round2(won * DAILY_PAYOUT);
  const grossLossUnits = round2(lost);
  const netUnits = round2(grossProfitUnits - grossLossUnits);
  return {
    won, lost, draws, n: won + lost,
    winRate: won + lost ? Number((won / (won + lost) * 100).toFixed(1)) : null,
    grossProfitUnits, grossLossUnits,
    profitFactor: grossLossUnits ? Number((grossProfitUnits / grossLossUnits).toFixed(3)) : null,
    netUnits, units: netUnits,
  };
}

const tierKey = row => {
  const setup = String(row.setup || '');
  if (setup.endsWith('t2')) return 'standard';
  if (setup.endsWith('t3')) return 'frequent';
  return 'strong';
};

function segment(rows) {
  return {
    ...dailyTally(rows),
    tiers: {
      strong: dailyTally(rows.filter(r => tierKey(r) === 'strong')),
      standard: dailyTally(rows.filter(r => tierKey(r) === 'standard')),
      frequent: dailyTally(rows.filter(r => tierKey(r) === 'frequent')),
    },
  };
}

const settledAt = row => row.expires_at ?? row.expiresAt ?? row.settled_at ?? row.settledAt;
const inPeriod = (row, dates) => dates.has(lagosDateKey(settledAt(row)));
const beforePeriod = (row, firstDate) => {
  const key = lagosDateKey(settledAt(row));
  return key != null && key < firstDate;
};

export function buildDailyBreakdown({ cryptoRows = [], forexRows = [], nowMs = Date.now(), days = 8 } = {}) {
  const todayKey = lagosDateKey(nowMs);
  const [year, month, day] = todayKey.split('-').map(Number);
  const todayUtc = Date.UTC(year, month - 1, day);
  const dates = Array.from({ length: days }, (_, i) =>
    new Date(todayUtc - (days - 1 - i) * DAY_MS).toISOString().slice(0, 10));
  const dateSet = new Set(dates);

  const crypto = cryptoRows.filter(r => r.result);
  const forex = forexRows.filter(r => r.result && !Number(r.rollover));
  const segments = {
    cryptoDelivered: crypto.filter(r => !Number(r.shadow)),
    cryptoShadow: crypto.filter(r => Number(r.shadow)),
    forexDelivered: forex.filter(r => Number(r.delivered)),
    forexShadow: forex.filter(r => !Number(r.delivered)),
  };
  segments.combinedDelivered = [...segments.cryptoDelivered, ...segments.forexDelivered];
  segments.combinedShadow = [...segments.cryptoShadow, ...segments.forexShadow];
  segments.combinedAll = [...crypto, ...forex];

  const byDay = dates.map(date => ({
    date,
    ...Object.fromEntries(Object.entries(segments).map(([name, rows]) => [
      name, segment(rows.filter(r => lagosDateKey(settledAt(r)) === date))])),
  }));
  const totals = Object.fromEntries(Object.entries(segments).map(([name, rows]) => [
    name, segment(rows.filter(r => inPeriod(r, dateSet)))]));
  const reconciliation = Object.fromEntries(Object.entries(segments).map(([name, rows]) => [
    name, {
      period: dailyTally(rows.filter(r => inPeriod(r, dateSet))),
      beforePeriod: dailyTally(rows.filter(r => beforePeriod(r, dates[0]))),
      afterPeriod: dailyTally(rows.filter(r => {
        const key = lagosDateKey(settledAt(r));
        return key != null && key > dates.at(-1);
      })),
      allTime: dailyTally(rows),
    }]));

  return {
    timezone: 'Africa/Lagos',
    basis: 'Settlement date in Lagos time',
    payout: DAILY_PAYOUT,
    stakeUnits: 1,
    definition: 'Profit factor means gross profit units divided by gross loss units. Each win adds 0.8 units at 80 percent payout. Each loss subtracts 1 unit. Draws add nothing. Net units means gross profit units minus gross loss units.',
    period: { from: dates[0], to: dates.at(-1), days: dates.length },
    days: byDay,
    totals,
    reconciliation,
  };
}
