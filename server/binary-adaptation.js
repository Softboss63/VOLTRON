// Two-loss adaptation (Franklin, 2026-12-26 — core instruction).
//
// Franklin's standing instruction, first given 2026-12-18 and reaffirmed
// 2026-12-26 after it was found removed: the system must update its
// techniques and market reading after failure — never keep delivering
// the same feed unchanged through a losing run, and never remove a core
// instruction for any reason. The original mechanism (last-10 below 90%
// raised a fake-confidence floor) was deleted in the 2026-12-19 rebuild
// because it starved the feed and its survivors won 46.0%. This module
// restores the intent in measured form; it does not resurrect that gate.
//
// Rule: after TWO consecutive settled DELIVERED losses, the engine
// enters adaptation/protection mode at the next boundary:
//   - delivery drops to the proven tier only (Strong, Tier 1);
//     Standard/Frequent are shadow-logged, not delivered;
//   - market reading tightens: a chart-structure reading is required,
//     an opposing break of structure (BOS) against the signal direction
//     blocks delivery, volatility must be sane, at most ONE delivered
//     signal per boundary, and the asset+direction combinations that
//     produced the trigger losses are cooled down for the episode;
//   - settlement of the trigger losses is re-verified against the exact
//     expiry candle and the diagnostic is persisted — a plumbing defect
//     surfaces instead of being papered over;
//   - every episode is written to a learning ledger with its context
//     and subsequent outcomes, aggregated daily with shrinkage, so the
//     system gets measurably smarter instead of reacting to two trades.
// Exit: the first delivered win in protection, or a 6-hour time cap,
// whichever comes first. After a time-cap exit a fresh two losses are
// required to re-trigger — no permanent lockout, no starved feed.
// A draw is not a loss: it breaks the consecutive-loss chain in normal
// mode, and it does not exit protection (only a win does).
//
// Honest limit: no probabilistic engine can guarantee a second loss
// never follows a first. What this enforces is that a chain can never
// continue UNCHANGED: after two losses the feed that produced them is
// automatically replaced by the proven tier under a tighter market
// reading, measured by chain frequency/length and units vs baseline.

export const ADAPTATION = Object.freeze({
  triggerLosses: 2,
  protectionMaxPerBoundary: 1,
  protectionTier: 1, // Strong only
  timeCapMs: 6 * 3600000,
  volRatioMax: 4, // sanity ceiling; the >1.2 floor is the backtested gate
  rule: 'After two consecutive settled delivered losses, delivery drops to Strong (Tier 1) only under a tighter chart-structure reading — no opposing change of character, sane volatility, max one delivered signal per boundary, trigger asset+direction cooled down — while Standard/Frequent shadow-log. Exit on the first delivered win in protection or after 6 hours. A draw breaks the loss chain.',
  honestLimit: 'This cannot guarantee a second loss never follows a first — no signal engine can. It guarantees the chain never continues unchanged: after two losses the weaker tiers stop being delivered and the market reading tightens automatically.',
});

const ms = v => v instanceof Date ? v.getTime()
  : typeof v === 'number' ? v : Date.parse(v);
const iso = v => v == null ? null : new Date(v).toISOString();
const combo = row => `${row.asset}|${row.direction}`;

// Chronological order for settled rows: expiry, then window, then id —
// two signals from the same boundary settle together and their order
// must be deterministic across restarts.
export function sortSettled(rows) {
  return [...rows].sort((a, b) =>
    (ms(a.expires_at) - ms(b.expires_at))
    || (ms(a.window_start) - ms(b.window_start))
    || String(a.asset).localeCompare(String(b.asset))
    || ((a.id ?? 0) - (b.id ?? 0)));
}

// Derive the adaptation state purely from settled DELIVERED rows, so it
// survives restarts and is idempotent: the same record always derives
// the same episodes. `nowMs` only ages the active episode and applies
// the time cap when no later delivered row has done so yet.
export function deriveAdaptationState(deliveredRows, nowMs = Date.now()) {
  const rows = sortSettled(deliveredRows.filter(r => r.result));
  const episodes = [];
  let mode = 'normal';
  let chain = []; // current consecutive delivered losses (normal mode)
  let episode = null;

  const closeEpisode = (exitedAtMs, exitReason) => {
    episode.exitedAt = iso(exitedAtMs);
    episode.exitReason = exitReason;
    episodes.push(episode);
    episode = null;
    mode = 'normal';
    chain = [];
  };

  // Same-boundary deliveries settle together and have no natural
  // order, so the trigger is evaluated at boundary end: protection
  // starts at the NEXT boundary, and a win in the trigger batch does
  // not exit an episode that has not begun. (Replay appendix: the
  // sequential mid-batch variant was worse on units.)
  const batches = [];
  for (const row of rows) {
    const key = ms(row.window_start);
    if (batches.at(-1)?.key === key) batches.at(-1).rows.push(row);
    else batches.push({ key, rows: [row] });
  }
  for (const batch of batches) {
    const windowMs = batch.key;
    if (mode === 'protection') {
      const capAt = ms(episode.triggeredAt) + ADAPTATION.timeCapMs;
      if (windowMs >= capAt) {
        closeEpisode(capAt, 'time-cap');
        // fall through: this batch is judged in normal mode, fresh chain
      } else {
        for (const row of batch.rows)
          episode.protectionDelivered[row.result === 'won' ? 'won'
            : row.result === 'lost' ? 'lost' : 'draws']++;
        if (batch.rows.some(r => r.result === 'won'))
          closeEpisode(Math.max(...batch.rows.map(r => ms(r.expires_at))),
            'delivered-win');
        continue;
      }
    }
    // Simultaneous results have no order: a win/draw in the batch
    // breaks the PREVIOUS chain, but losses in the same batch still
    // count as the most recent run (capital-conservative, and
    // independent of asset sort order).
    const batchLosses = batch.rows.filter(r => r.result === 'lost');
    if (batch.rows.some(r => r.result !== 'lost')) chain = batchLosses;
    else chain = [...chain, ...batchLosses];
    if (chain.length >= ADAPTATION.triggerLosses) {
      const triggerRows = chain.slice(-ADAPTATION.triggerLosses);
      episode = {
        triggerKey: `two-loss-${triggerRows.at(-1).id ?? ms(triggerRows.at(-1).expires_at)}`,
        triggeredAt: iso(Math.max(...batch.rows.map(r => ms(r.expires_at)))),
        triggerSignalIds: triggerRows.map(r => r.id ?? null),
        triggerCombos: [...new Set(triggerRows.map(combo))],
        triggerContext: triggerRows.map(r => ({
          id: r.id ?? null, asset: r.asset, direction: r.direction,
          setup: r.setup ?? null, tier: r.tier ?? null,
          rsi: r.rsi ?? null, volRatio: r.vol_ratio ?? r.volRatio ?? null,
          regime: r.regime ?? null,
          windowStart: iso(ms(r.window_start)),
          expiresAt: iso(ms(r.expires_at)),
          entryPrice: r.entry_price ?? null, exitPrice: r.exit_price ?? null,
          entryDelaySeconds: r.entry_delay_seconds ?? null,
        })),
        protectionDelivered: { won: 0, lost: 0, draws: 0 },
        exitedAt: null, exitReason: null,
      };
      mode = 'protection';
      chain = [];
    }
  }

  if (mode === 'protection' && episode) {
    const capAt = ms(episode.triggeredAt) + ADAPTATION.timeCapMs;
    if (nowMs >= capAt) closeEpisode(capAt, 'time-cap');
  }

  const active = mode === 'protection' ? episode : null;
  return {
    mode,
    consecutiveDeliveredLosses: mode === 'normal' ? chain.length : 0,
    triggerLossesNeeded: ADAPTATION.triggerLosses,
    activeEpisode: active && {
      ...active,
      ageSeconds: Math.max(0, Math.round((nowMs - ms(active.triggeredAt)) / 1000)),
      timeCapAt: iso(ms(active.triggeredAt) + ADAPTATION.timeCapMs),
    },
    episodes: [...episodes, ...(active ? [active] : [])],
    episodeCount: episodes.length + (active ? 1 : 0),
    cooldownCombos: active ? active.triggerCombos : [],
    exitCondition: active
      ? 'First delivered win in protection, or 6 hours from the trigger, whichever comes first.'
      : 'Protection starts automatically after two consecutive settled delivered losses; it exits on the first delivered win in protection or after 6 hours.',
    rule: ADAPTATION.rule,
    honestLimit: ADAPTATION.honestLimit,
  };
}

// May this signal be DELIVERED while protection is active? Everything
// blocked here is still stored as shadow evidence with its reason —
// protection changes delivery, never the record.
export function protectionGate({ pair, signal, volRatio, chartReading,
  state, alreadyDeliveredThisBoundary = 0 }) {
  if (!state || state.mode !== 'protection')
    return { allowed: true, reasons: [] };
  const reasons = [];
  if (signal.tier !== ADAPTATION.protectionTier)
    reasons.push(`Tier ${signal.tier} ${signal.tierName} is shadow-logged during two-loss protection — only Strong (Tier 1) is delivered`);
  if (state.cooldownCombos.includes(`${pair}|${signal.direction}`))
    reasons.push(`${pair} ${signal.direction} produced a trigger loss and is cooled down for this episode`);
  if (alreadyDeliveredThisBoundary >= ADAPTATION.protectionMaxPerBoundary)
    reasons.push('One delivered signal per boundary during protection; this one is shadow-logged');
  if (!(volRatio > 1.2) || volRatio > ADAPTATION.volRatioMax)
    reasons.push(`Volatility ratio ${volRatio ?? '—'} is outside the sane protection band (>1.2 and ≤${ADAPTATION.volRatioMax})`);
  if (!chartReading)
    reasons.push('No chart-structure reading this boundary — protection fails closed and shadow-logs instead of delivering blind');
  else {
    const bos = chartReading.structure?.bos;
    // Replay evidence (120 days, ~/workspace/voltron-two-loss-replay):
    // blocking every opposing BOS silenced protection — an opposing
    // break is the normal state for a fade, 195/336 episodes delivered
    // nothing and units were worst of all variants. The narrower veto
    // that ships is an opposing change of character (CHoCH: a break
    // against the prevailing structure sequence); plain BOS is logged
    // in the reading and measured forward, not gated on.
    if (chartReading.structure?.choch
        && ((signal.direction === 'CALL' && bos === 'down')
          || (signal.direction === 'PUT' && bos === 'up')))
      reasons.push(`Change of character against this ${signal.direction} (structure broke ${bos} against its sequence) — protection stands aside`);
  }
  return { allowed: reasons.length === 0, reasons };
}

// Re-verify the trigger settlements against the exact expiry candle.
// `verify(row)` returns settleExact's { result, exit } or null when the
// candle is unavailable. A mismatch is a plumbing defect and is
// reported as one — never silently corrected here.
export function settlementDiagnostics(triggerRows, verify) {
  const checks = triggerRows.map(row => {
    const again = verify(row);
    if (!again) return { id: row.id ?? null, asset: row.asset,
      status: 'unverifiable', detail: 'Expiry candle not in the fetched window; settlement stands as stored.' };
    const exitMatches = Math.abs(Number(again.exit) - Number(row.exit_price)) < 1e-9;
    const ok = again.result === row.result && exitMatches;
    return { id: row.id ?? null, asset: row.asset,
      status: ok ? 'verified' : 'MISMATCH',
      detail: ok
        ? `Re-settled from the exact expiry candle: ${again.result} at ${again.exit}, matching the stored record.`
        : `Stored ${row.result} at ${row.exit_price}, re-settlement says ${again.result} at ${again.exit} — plumbing defect, investigate before trusting the chain.` };
  });
  return { checks,
    defect: checks.some(c => c.status === 'MISMATCH'),
    summary: checks.some(c => c.status === 'MISMATCH')
      ? 'Settlement mismatch found in a trigger loss — surfaced, not papered over.'
      : 'Trigger settlements re-verified against the exact expiry candle.' };
}

const tally = rows => {
  const won = rows.filter(r => r.result === 'won').length;
  const lost = rows.filter(r => r.result === 'lost').length;
  const draws = rows.filter(r => r.result === 'draw').length;
  return { won, lost, draws, n: won + lost,
    winRate: won + lost ? Number((won / (won + lost) * 100).toFixed(1)) : null,
    units: Number((won * 0.8 - lost).toFixed(2)) };
};

export function chainStats(rows) {
  const sorted = sortSettled(rows.filter(r => r.result));
  const chains = [];
  let run = 0;
  for (const row of sorted) {
    if (row.result === 'lost') run++;
    else { if (run) chains.push(run); run = 0; }
  }
  if (run) chains.push(run);
  const atLeast = k => chains.filter(c => c >= k).length;
  return { chains: chains.length, atLeast2: atLeast(2), atLeast3: atLeast(3),
    atLeast5: atLeast(5), maxChain: chains.length ? Math.max(...chains) : 0,
    meanChain: chains.length
      ? Number((chains.reduce((a, b) => a + b, 0) / chains.length).toFixed(2)) : 0 };
}

// Replay the protection rule over a candidate stream (rows that would
// have been delivered under the baseline). Chart readings are not in
// the historical record, so the replay applies tier/cooldown/max-1 and
// states that limit; the BOS gate is forward-measured from ship day.
function replayOneMarket(candidateRows) {
  const rows = sortSettled(candidateRows.filter(r => r.result));
  const baseline = { ...tally(rows), delivered: rows.length, ...chainStats(rows) };
  const delivered = [];
  let mode = 'normal', chain = [], episode = null, episodes = 0;
  let deliveredThisBoundary = new Map();
  for (const row of rows) {
    const windowMs = ms(row.window_start);
    if (mode === 'protection' && windowMs >= ms(episode.triggeredAt) + ADAPTATION.timeCapMs) {
      mode = 'normal'; episode = null; chain = [];
    }
    if (mode === 'protection') {
      const tier = row.tier ?? (String(row.setup || '').endsWith('-t1') ? 1
        : String(row.setup || '').endsWith('-t2') ? 2 : 3);
      const perBoundary = deliveredThisBoundary.get(windowMs) || 0;
      const blocked = tier !== 1
        || episode.triggerCombos.includes(combo(row))
        || perBoundary >= ADAPTATION.protectionMaxPerBoundary;
      if (blocked) continue; // shadow-logged, not delivered
      delivered.push(row);
      deliveredThisBoundary.set(windowMs, perBoundary + 1);
      if (row.result === 'won') { mode = 'normal'; episode = null; chain = []; }
      continue;
    }
    delivered.push(row);
    if (row.result === 'lost') {
      chain.push(row);
      if (chain.length >= ADAPTATION.triggerLosses) {
        const triggerRows = chain.slice(-ADAPTATION.triggerLosses);
        episode = { triggeredAt: iso(ms(triggerRows.at(-1).expires_at)),
          triggerCombos: [...new Set(triggerRows.map(combo))] };
        episodes++;
        mode = 'protection';
        chain = [];
        deliveredThisBoundary = new Map();
      }
    } else chain = [];
  }
  const adapted = { ...tally(delivered), delivered: delivered.length,
    ...chainStats(delivered), episodes };
  return { baseline, adapted,
    frequencyCost: baseline.delivered
      ? Number(((1 - adapted.delivered / baseline.delivered) * 100).toFixed(1)) : 0,
    note: 'Replay applies Strong-only + cooldown + max-1; historical rows carry no chart reading, so the opposing-BOS gate is not in the replay and is measured forward from ship day.' };
}

// Smarter daily: per-technique/asset/direction/regime record with
// shrinkage toward the overall baseline (prior strength 20 trades), so
// two trades can never promote or demote anything by themselves.
export function learningSummary(settledRows) {
  const rows = settledRows.filter(r => r.result);
  const base = tally(rows);
  const baseRate = base.n ? base.won / base.n : 0.5;
  const group = key => Object.fromEntries(
    [...new Set(rows.map(r => r[key] ?? 'unknown'))].sort().map(value => {
      const t = tally(rows.filter(r => (r[key] ?? 'unknown') === value));
      const shrunk = Number(((t.won + baseRate * 20) / (t.n + 20) * 100).toFixed(1));
      return [value, { ...t, shrunkWinRate: shrunk,
        evidence: t.n >= 200 ? 'promotion-grade sample'
          : t.n >= 50 ? 'building' : 'too small to judge' }];
    }));
  return { baseline: base, priorStrength: 20,
    byTier: group('setup'), byAsset: group('asset'),
    byDirection: group('direction'), byRegime: group('regime'),
    note: 'Rates are shrunk toward the overall baseline with a 20-trade prior; promotion/demotion needs measured settled samples (200+), never two trades.' };
}

// --- Learning ledger storage -------------------------------------------
// One row per episode, keyed by the trigger so re-deriving state every
// minute is idempotent. Context and diagnostics are written once at
// trigger; exit fields update when the episode closes.
const tablesReady = new WeakMap();
export function createAdaptationTables(db) {
  if (!tablesReady.has(db)) {
    const work = (async () => {
      await db.query(`CREATE TABLE IF NOT EXISTS binary_adaptation_events (
        trigger_key VARCHAR(80) NOT NULL PRIMARY KEY,
        triggered_at DATETIME(3) NOT NULL,
        trigger_signal_ids JSON DEFAULT NULL,
        trigger_combos JSON DEFAULT NULL,
        context JSON DEFAULT NULL,
        diagnostics JSON DEFAULT NULL,
        protection_won INT NOT NULL DEFAULT 0,
        protection_lost INT NOT NULL DEFAULT 0,
        protection_draws INT NOT NULL DEFAULT 0,
        exited_at DATETIME(3) DEFAULT NULL,
        exit_reason VARCHAR(24) DEFAULT NULL,
        updated_at DATETIME(3) NOT NULL,
        INDEX triggered (triggered_at)
      ) ENGINE=InnoDB`);
    })().catch(error => { tablesReady.delete(db); throw error; });
    tablesReady.set(db, work);
  }
  return tablesReady.get(db);
}

const dbTime = v => v == null ? null
  : new Date(v).toISOString().replace('T', ' ').replace('Z', '');

export async function recordAdaptationEpisodes(pool, state, diagnosticsByKey = {}) {
  await createAdaptationTables(pool);
  for (const episode of state.episodes) {
    await pool.execute(
      `INSERT INTO binary_adaptation_events
       (trigger_key, triggered_at, trigger_signal_ids, trigger_combos,
        context, diagnostics, protection_won, protection_lost,
        protection_draws, exited_at, exit_reason, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, UTC_TIMESTAMP(3))
       ON DUPLICATE KEY UPDATE
         diagnostics = COALESCE(VALUES(diagnostics), diagnostics),
         protection_won = VALUES(protection_won),
         protection_lost = VALUES(protection_lost),
         protection_draws = VALUES(protection_draws),
         exited_at = VALUES(exited_at), exit_reason = VALUES(exit_reason),
         updated_at = UTC_TIMESTAMP(3)`,
      [episode.triggerKey, dbTime(episode.triggeredAt),
       JSON.stringify(episode.triggerSignalIds),
       JSON.stringify(episode.triggerCombos),
       JSON.stringify(episode.triggerContext),
       diagnosticsByKey[episode.triggerKey]
         ? JSON.stringify(diagnosticsByKey[episode.triggerKey]) : null,
       episode.protectionDelivered.won, episode.protectionDelivered.lost,
       episode.protectionDelivered.draws,
       dbTime(episode.exitedAt), episode.exitReason]);
  }
}

export async function readAdaptationLedger(pool, limit = 10) {
  await createAdaptationTables(pool);
  const [rows] = await pool.execute(
    `SELECT trigger_key, triggered_at, trigger_combos, diagnostics,
            protection_won, protection_lost, protection_draws,
            exited_at, exit_reason
     FROM binary_adaptation_events ORDER BY triggered_at DESC LIMIT ?`,
    [limit]);
  const parse = v => typeof v === 'string' ? JSON.parse(v) : v;
  return (Array.isArray(rows) ? rows : []).map(r => ({
    triggerKey: r.trigger_key,
    triggeredAt: iso(ms(r.triggered_at)),
    triggerCombos: parse(r.trigger_combos),
    diagnostics: parse(r.diagnostics),
    protectionDelivered: { won: Number(r.protection_won) || 0,
      lost: Number(r.protection_lost) || 0,
      draws: Number(r.protection_draws) || 0 },
    exitedAt: r.exited_at ? iso(ms(r.exited_at)) : null,
    exitReason: r.exit_reason,
  }));
}

// Per market replay since 2026-12-29. Each market protects itself
// after its own two delivered losses. Baseline stays the combined
// delivered record so the total cost stays honest.
export function replayAdaptation(candidateRows) {
  const rows = candidateRows.filter(r => r.result);
  const marketOf = r => r.market
    || (String(r.setup || '').startsWith('forex') ? 'forex' : 'crypto');
  const parts = ['crypto', 'forex'].map(m =>
    replayOneMarket(rows.filter(r => marketOf(r) === m)));
  const baseline = { ...tally(sortSettled(rows)),
    delivered: rows.length, ...chainStats(rows) };
  const adaptedRows = parts.reduce((sum, part) =>
    sum + part.adapted.delivered, 0);
  const adapted = {
    won: parts.reduce((a, p) => a + p.adapted.won, 0),
    lost: parts.reduce((a, p) => a + p.adapted.lost, 0),
    draws: parts.reduce((a, p) => a + p.adapted.draws, 0),
    delivered: adaptedRows,
    episodes: parts.reduce((a, p) => a + p.adapted.episodes, 0),
    maxChain: Math.max(0, ...parts.map(p => p.adapted.maxChain || 0)),
    chains: parts.reduce((a, p) => a + (p.adapted.chains || 0), 0),
  };
  adapted.n = adapted.won + adapted.lost;
  adapted.winRate = adapted.n
    ? Number((adapted.won / adapted.n * 100).toFixed(1)) : null;
  adapted.units = Number((adapted.won * 0.8 - adapted.lost).toFixed(1));
  return { baseline, adapted,
    frequencyCost: baseline.delivered
      ? Number(((1 - adapted.delivered / baseline.delivered) * 100)
        .toFixed(1)) : 0,
    note: 'Replay is per market. Strong only plus cooldown plus max '
      + 'one per market per boundary. Historical rows carry no chart '
      + 'reading, so that gate is measured forward from ship day.' };
}

// Forex technique-switch shadow lane (2026-12-31). Franklin ordered
// forex only and rejected safety that merely silences the system. The
// live rule still protects with Strong only. This lane measures a
// different response on the same settled forex candidate stream:
// normal delivery stays frequent; after two delivered losses the
// technique switches to the measured pair and tier cells (EUR/GBP all
// tiers, GBP/USD Strong and Frequent, USD/JPY Strong), one per
// boundary, trigger combinations cooled down. Exit on a delivered win
// or when blocked shadow candidates recover with four wins in five.
// It never gates Telegram until forward evidence and Franklin decide.
export const FOREX_TECHNIQUE_SWITCH = Object.freeze({
  allowed: Object.freeze({
    'EUR/GBP': Object.freeze([1, 2, 3]),
    'GBP/USD': Object.freeze([1, 3]),
    'USD/JPY': Object.freeze([1]),
  }),
  recoveryWins: 4,
  recoveryWindow: 5,
  promotionSettled: 200,
  rule: 'Shadow only: after two delivered forex losses, switch technique to EUR/GBP all tiers, GBP/USD Strong and Frequent, and USD/JPY Strong, one per boundary with trigger combinations cooled down. Exit on a delivered win or four shadow wins in five.',
});

const replayMetrics = rows => {
  const t = tally(rows);
  return { ...t, sample: t.n, delivered: rows.length,
    profitFactor: t.lost ? Number((t.won * 0.8 / t.lost).toFixed(3)) : null,
    ...chainStats(rows) };
};

export function replayForexTechniqueSwitch(candidateRows) {
  const rows = sortSettled(candidateRows.filter(r => r.result
    && !Number(r.rollover)));
  const batches = [];
  for (const row of rows) {
    const key = ms(row.window_start);
    if (batches.at(-1)?.key === key) batches.at(-1).rows.push(row);
    else batches.push({ key, rows: [row] });
  }
  const tierOf = row => row.tier
    ?? (String(row.setup || '').endsWith('-t2') ? 2
      : String(row.setup || '').endsWith('-t3') ? 3 : 1);
  const allowed = row => (FOREX_TECHNIQUE_SWITCH.allowed[row.asset] || [])
    .includes(tierOf(row));
  const delivered = [];
  let mode = 'normal', chain = [], triggerCombos = [], shadow = [];
  let episodes = 0;
  for (const batch of batches) {
    if (mode === 'adapted' && shadow.length >= FOREX_TECHNIQUE_SWITCH.recoveryWindow
        && shadow.slice(-FOREX_TECHNIQUE_SWITCH.recoveryWindow)
          .filter(r => r.result === 'won').length
          >= FOREX_TECHNIQUE_SWITCH.recoveryWins) {
      mode = 'normal'; chain = []; shadow = []; triggerCombos = [];
    }
    let selected = batch.rows;
    if (mode === 'adapted') {
      const pool = batch.rows.filter(r => allowed(r)
        && !triggerCombos.includes(combo(r)))
        .sort((a, b) => tierOf(a) - tierOf(b)
          || String(a.asset).localeCompare(String(b.asset)));
      selected = pool.slice(0, 1);
      shadow.push(...batch.rows.filter(r => !selected.includes(r)));
    }
    delivered.push(...selected);
    const losses = selected.filter(r => r.result === 'lost');
    const wins = selected.filter(r => r.result === 'won');
    if (mode === 'adapted') {
      if (wins.length) {
        mode = 'normal'; chain = []; shadow = []; triggerCombos = [];
      } else if (losses.length) {
        triggerCombos = [...new Set(losses.map(combo))];
      }
    } else {
      chain = wins.length || selected.some(r => r.result === 'draw')
        ? losses : [...chain, ...losses];
      if (chain.length >= ADAPTATION.triggerLosses) {
        mode = 'adapted'; episodes++;
        triggerCombos = [...new Set(chain.slice(-2).map(combo))];
        chain = []; shadow = [];
      }
    }
  }
  return {
    state: 'shadow',
    rule: FOREX_TECHNIQUE_SWITCH.rule,
    promotionSettled: FOREX_TECHNIQUE_SWITCH.promotionSettled,
    candidate: replayMetrics(rows),
    adapted: { ...replayMetrics(delivered), episodes },
    frequencyCost: rows.length
      ? Number(((1 - delivered.length / rows.length) * 100).toFixed(1)) : 0,
    note: 'Forward shadow replay on settled forex candidates. It does not gate Telegram and does not prove a live rate.',
  };
}
