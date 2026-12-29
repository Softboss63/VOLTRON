# Two-loss adaptation (core instruction)

Franklin's standing instruction (2026-12-18, reaffirmed 2026-12-26):
**never remove a core instruction the system runs on, for any reason.
After two repeated losses the system must update its techniques,
market reading, market watch, trade settlement review, price action
and chart-pattern reading, and get smarter daily — smarter, not
dumber. Muse checks Voltron every hour.**

History, plainly: the original mechanism (last-10 below 90% raised a
confidence floor) was deleted in the 2026-12-19 rebuild because the
confidence was fiction — the gate starved the feed and its survivors
won 46.0%. Deleting that mechanism was right; deleting the core
instruction with it was not. This layer restores the intent in
measured form and does not resurrect the old gate.

## The rule

After **two consecutive settled delivered losses** (a draw is not a
loss and breaks the chain), the engine enters adaptation/protection
mode at the next boundary:

- **Technique update:** delivery drops to the proven tier only —
  Strong (Tier 1, measured 57.6% backtest, 66–34 live at ship time).
  Standard/Frequent are shadow-logged with their block reason, not
  delivered, while protection is active.
- **Market reading update:** every signalling asset gets a
  chart-structure reading from the same 1-minute candles (swings,
  levels, BOS/CHoCH, Bollinger, VWAP — `binary-chart.js`), logged on
  the signal. In protection a signal is delivered only if the reading
  exists, no change of character (CHoCH) opposes its direction,
  volatility is
  sane (ATR ratio > 1.2 and ≤ 4), at most one signal is delivered per
  boundary, and the asset+direction combinations that produced the
  trigger losses are cooled down for the episode.
- **Settlement review:** the trigger losses are re-settled from the
  exact expiry candle; the diagnostic is persisted in the ledger. A
  mismatch is surfaced as a plumbing defect, never papered over.
- **Market watch:** Muse checks Voltron hourly (cron
  `voltron-hourly-loss-watch`, silent when healthy) for loss chains,
  adaptation state, settlement/feed health and delivery failures.
- **Smarter daily:** every episode is persisted in
  `binary_adaptation_events` with trigger context (asset, direction,
  tier, RSI, volatility, regime), diagnostics, protection outcomes
  and exit. The stats API and trader page expose the learning
  summary: per-technique/asset/direction/regime records shrunk toward
  baseline with a 20-trade prior. Promotion/demotion needs measured
  settled samples (200+), never two trades.

**Exit:** first delivered win in protection, or 6 hours from the
trigger, whichever comes first. After a time-cap exit a fresh two
losses are required to re-trigger. No permanent lockout, no starved
feed like the old gate.

State is derived deterministically from the settled delivered record
(`server/binary-adaptation.js`), so it survives restarts and is
idempotent per boundary. It is visible in `GET /api/binary/stats`
(`adaptation`), in the cycle summary, and on the trader page —
absence is never silent.

## Honest limit

No probabilistic signal engine can guarantee a second loss never
follows a first, and this system does not promise that. The
enforceable form is that a chain can never continue **unchanged**:
after two losses the weaker tiers stop being delivered and the market
reading tightens automatically. Success is measured by loss-chain
frequency/length and units versus baseline in the replay exposed in
the stats API, not by an impossible zero.

Replay (120 days historical, ~/workspace/voltron-two-loss-replay/
report.md): baseline 5,564 delivered, 55.4%, −12.6u, max chain 14,
94 chains ≥5. Shipped variant A (win-or-6h exit): 3,159 delivered
(−43.2% frequency), 55.2%, −21.0u pooled (train −19.6 / holdout
+11.2 — sign disagreement, so no unit claim), max chain 11, 42
chains ≥5, drawdown −118.8u → −87.4u, protection active 50% of
time across 409 episodes. Honestly: protection does not earn its
frequency cost on units in replay; it buys shorter worst chains and
smaller drawdown, as Franklin ordered, with eyes open. The
opposing-BOS gate variant was worse (−16.2u pooled, 195/336
episodes delivered nothing — an opposing break is the normal state
for a fade), so plain BOS is logged and measured forward, and only
the narrower opposing-CHoCH veto gates delivery. Strong-only always
(+68.8u at 14/day) remains a reference, not the design: it would
end the frequent tiers Franklin asked for. Franklin's on/off switch is never
touched by this layer; sessions stay internal
and are never displayed; 1-minute candles/expiry only.

Update 2026-12-29: forex delivery went live at Franklin's order, and
delivered forex losses count in the same chain. The first live chain
(GBP/USD Standard PUT losses 08:15Z + 08:20Z) exposed two gaps, both
fixed the same morning: (1) forex settles inside its own boundary run,
after the cycle's protection snapshot, so the 08:25Z boundary delivered
a Frequent plus a second signal in what should have been protection —
protection is now re-derived after forex settlement, before delivery;
(2) the stats API and trader page derived adaptation from crypto rows
alone, hiding forex-triggered episodes — every reader now derives the
same combined crypto+forex delivered record the cycle gates on.

Update 2026-12-29 evening: protection is now per market. Franklin
called the system inefficient after only four delivered forex trades
in a day, and a crypto loss chain had silenced forex weaker tiers for
hours. The core instruction is preserved inside each market: two
consecutive delivered losses in crypto protect crypto, and two in
forex protect forex. One market no longer starves the other. The
combined delivered record stays visible in stats, replay runs per
market, and each market keeps its own cooldowns and its own one
delivered per boundary cap while protected. A win in the other
market does not exit protection. Exit stays own market delivered win
or the six hour cap.
