export const journeyStyles = {
  steady: { label: 'Steady percentage', description: 'Prioritize smaller, consistent exposure.', base: .5, build: .5, compound: .5, protect: .25 },
  balanced: { label: 'Balanced growth', description: 'Blend a measured start with modest compounding.', base: .5, build: .75, compound: 1, protect: .5 },
  growth: { label: 'Fast target · high risk', description: 'Higher exposure; greater chance of a sharp drawdown.', base: .75, build: 1, compound: 1.5, protect: .75 },
};
export const journeyStages = [
  { id: 'base', from: 0, to: 25, label: 'Protect the base', method: 'Flat unit', action: 'Keep the unit small and fixed from starting capital.' },
  { id: 'build', from: 25, to: 50, label: 'Build steadily', method: 'Bankroll percentage', action: 'Size from the current bankroll, with a hard exposure cap.' },
  { id: 'compound', from: 50, to: 75, label: 'Measured compounding', method: 'Fractional compounding', action: 'At the 50% profit milestone, size from the updated bankroll.' },
  { id: 'protect', from: 75, to: 100, label: 'Protect progress', method: 'Reduced fractional unit', action: 'Reduce the percentage as you approach the target.' },
];

// UI and background worker use the same integer-kobo limits.
// Same calculation, but it also names whichever limit actually binds, so
// the caption under the stake can't credit the wrong reason.
export function suggestedUnitDetail(data, reserved = 0) {
  const { settings: s, goal, monthly, lifetime, recentSettledStakes = [] } = data;
  const balance = data.balance - reserved;
  if (!s.openingBalance || !s.targetProfit || balance <= 0 || data.goalExpired ||
      data.goalPending || goal.net >= s.targetProfit) return { amount: 0, reason: null };
  const progress = 100 * goal.net / s.targetProfit;
  const phase = journeyStages.find(stage => progress < stage.to);
  const rate = (journeyStyles[s.goalStyle] || journeyStyles.balanced)[phase.id];
  const basis = phase.id === 'base' ? s.openingBalance : balance;
  const limits = [
    { value: basis * rate / 100, reason: `${rate}% ${phase.label.toLowerCase()} unit` },
    { value: balance * .02, reason: '2% of bankroll cap' },
  ];
  if (recentSettledStakes.length) {
    const sorted = [...recentSettledStakes].sort((a,b) => a-b);
    const i = Math.floor(sorted.length / 2);
    const median = sorted.length % 2 ? sorted[i] : (sorted[i-1] + sorted[i]) / 2;
    limits.push({ value: median * balance / s.openingBalance, reason: `median of ${recentSettledStakes.length} recent settled tickets, scaled to bankroll` });
  }
  if (s.maxStake) limits.push({ value: s.maxStake, reason: 'your per-ticket stake limit' });
  if (s.monthlyStakeBudget) limits.push({ value: s.monthlyStakeBudget - monthly.stakeUsed - reserved, reason: 'what’s left of this month’s stake budget' });
  if (s.monthlyLossLimit) limits.push({ value: s.monthlyLossLimit + monthly.net - lifetime.pendingStake - reserved, reason: 'your monthly loss limit' });
  const binding = limits.reduce((a, b) => b.value < a.value ? b : a);
  return Number.isFinite(binding.value)
    ? { amount: Math.max(0, Math.floor(binding.value)), reason: binding.reason }
    : { amount: 0, reason: null };
}
export function suggestedUnit(data, reserved = 0) {
  return suggestedUnitDetail(data, reserved).amount;
}
