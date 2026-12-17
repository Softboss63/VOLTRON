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
export function suggestedUnit(data, reserved = 0) {
  const { settings: s, goal, monthly, lifetime, recentSettledStakes = [] } = data;
  const balance = data.balance - reserved;
  if (!s.openingBalance || !s.targetProfit || balance <= 0 || data.goalExpired ||
      data.goalPending || goal.net >= s.targetProfit) return 0;
  const progress = 100 * goal.net / s.targetProfit;
  const phase = journeyStages.find(stage => progress < stage.to);
  const rate = (journeyStyles[s.goalStyle] || journeyStyles.balanced)[phase.id];
  const basis = phase.id === 'base' ? s.openingBalance : balance;
  let cap = Math.min(basis * rate / 100, balance * .02);
  if (recentSettledStakes.length) {
    const sorted = [...recentSettledStakes].sort((a,b) => a-b);
    const i = Math.floor(sorted.length / 2);
    const median = sorted.length % 2 ? sorted[i] : (sorted[i-1] + sorted[i]) / 2;
    cap = Math.min(cap, median * balance / s.openingBalance);
  }
  if (s.maxStake) cap = Math.min(cap, s.maxStake);
  if (s.monthlyStakeBudget) cap = Math.min(cap, s.monthlyStakeBudget - monthly.stakeUsed - reserved);
  if (s.monthlyLossLimit) cap = Math.min(cap, s.monthlyLossLimit + monthly.net - lifetime.pendingStake - reserved);
  return Number.isFinite(cap) ? Math.max(0, Math.floor(cap)) : 0;
}
