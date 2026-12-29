import { useCallback, useEffect, useRef, useState } from 'react';
import './binary-trader.css';
import { plainCopy } from './format.js';

const wat = value => new Intl.DateTimeFormat('en-GB',
  { timeZone: 'Africa/Lagos', hour: '2-digit', minute: '2-digit', second: '2-digit',
    hour12: false }).format(new Date(value));
const watShort = value => new Intl.DateTimeFormat('en-GB',
  { timeZone: 'Africa/Lagos', day: '2-digit', month: 'short', hour: '2-digit',
    minute: '2-digit', hour12: false }).format(new Date(value));
// Fixed decimals per magnitude, so one row doesn't read 44,967.86 / 57.7 / 0.7568.
const num = value => {
  if (value == null) return '—';
  const n = Number(value), digits = Math.abs(n) < 1 ? 4 : 2;
  return n.toLocaleString('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits });
};
const pct = value => Number.isFinite(Number(value)) ? Number(value).toFixed(1) + '%' : '—';
const units = value => (Number(value) > 0 ? '+' : '') + Number(value || 0).toFixed(1);
const record = t => !t || !t.n ? 'nothing settled yet'
  : `${t.won}W-${t.lost}L${t.draws ? `-${t.draws}D` : ''} · ${pct(t.winRate)} of ${t.n} settled · ${units(t.units)} units at 80% payout`;
const countdown = ms => {
  const seconds = Math.max(0, Math.ceil(ms / 1000));
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
};
const subCandle = (c, label) => c
  ? `${label} ${c.direction === 'up' ? '↑' : c.direction === 'down' ? '↓' : '→'} ${c.direction} ${c.bodyBps > 0 ? '+' : ''}${c.bodyBps}bps · body ${Math.round(c.bodyShare * 100)}% of range · close ${Math.round(c.closePosition * 100)}% · ${c.trades} trades`
  : `${label} no trades`;
const tierStyle = indicator => indicator ? { background: indicator.fill, color: indicator.text, borderColor: indicator.border } : undefined;
const TierBadge = ({ tier, tierName, indicator, confidencePercent }) => tier ? <span className={`binary-tier-badge tier-${tier}`} style={tierStyle(indicator)} title={`${indicator?.colorName || ''} indicator`}>
  <span aria-hidden="true">{indicator?.emoji}</span> Tier {tier} {tierName}{confidencePercent != null ? ` · ${confidencePercent}% confidence` : ''}
</span> : null;
const regimeArrow = regime => regime?.direction === 'up' ? '↗'
  : regime?.direction === 'down' ? '↘' : '→';

// RSI decides everything here, so it gets a gauge with the tier bands on
// it. "How close is BTC to firing" should be a glance, not arithmetic.
const RsiGauge = ({ rsi }) => rsi == null ? null : <div className="rsi-gauge" role="img"
  aria-label={`RSI ${rsi}. Tier 1 fires at 25 or below and 75 or above, Tier 3 reaches 35 and 65.`}>
  <span className="rsi-band t3" style={{ left: '0%', width: '35%' }}/><span className="rsi-band t3" style={{ left: '65%', width: '35%' }}/>
  <span className="rsi-band t2" style={{ left: '0%', width: '30%' }}/><span className="rsi-band t2" style={{ left: '70%', width: '30%' }}/>
  <span className="rsi-band t1" style={{ left: '0%', width: '25%' }}/><span className="rsi-band t1" style={{ left: '75%', width: '25%' }}/>
  <span className="rsi-marker" style={{ left: `${Math.max(0, Math.min(100, rsi))}%` }}/>
</div>;
// Records as small tables. Middot paragraphs can't be compared.
const RecordTable = ({ title, entries }) => {
  const rows = Object.entries(entries || {}).filter(([, t]) => t?.n);
  if (!rows.length) return null;
  return <div className="record-table-wrap"><h3>{title}</h3>
    <table className="record-table"><thead><tr><th scope="col">Group</th><th scope="col" className="num">W–L</th><th scope="col" className="num">Win rate</th><th scope="col" className="num">Settled</th><th scope="col" className="num">Units</th></tr></thead>
    <tbody>{rows.map(([name, t]) => <tr key={name}><th scope="row">{name}</th>
      <td className="num">{t.won}–{t.lost}{t.draws ? `–${t.draws}D` : ''}</td>
      <td className="num"><span className="rate-bar"><span style={{ width: `${Math.min(100, t.winRate)}%` }}/></span>{pct(t.winRate)}</td>
      <td className="num">{t.n}</td><td className={`num ${t.units > 0 ? 'net-up' : t.units < 0 ? 'net-down' : ''}`}>{units(t.units)}</td></tr>)}</tbody></table></div>;
};

// Forex beside crypto: GBP/USD and USD/JPY all day, EUR/GBP in its
// home-market hours, three tiers each with their own measured labels.
// Franklin approved Telegram delivery on 2026-12-29 (overriding the
// shadow promotion bar by his word); delivery follows his on/off switch
// and a 45-second send-age cap, so stale signals stay shadow-logged.
// Every state renders deliberately — an empty-looking section reads as
// broken even when it's being honest.
const fxPrice = (value, digits) => value == null ? '—' : Number(value).toFixed(digits);
const watHm = value => new Intl.DateTimeFormat('en-GB',
  { timeZone: 'Africa/Lagos', hour: '2-digit', minute: '2-digit', hour12: false })
  .format(new Date(value));
// "15:25" today, "19 Dec, 23:55" once a reading has survived a weekend —
// the date is the whole point of a stale label.
const fxWhen = (value, now) => {
  const day = v => new Intl.DateTimeFormat('en-GB',
    { timeZone: 'Africa/Lagos', day: '2-digit', month: 'short' }).format(new Date(v));
  return day(value) === day(now) ? watHm(value) : watShort(value);
};
const fxAge = ms => {
  const minutes = Math.max(0, Math.floor(ms / 60000));
  if (minutes < 1) return 'under a minute ago';
  if (minutes < 60) return `${minutes} minute${minutes === 1 ? '' : 's'} ago`;
  const hours = Math.floor(minutes / 60), rest = minutes % 60;
  if (hours < 48) return `${hours}h${rest ? ` ${rest}m` : ''} ago`;
  return `${Math.floor(hours / 24)} days ago`;
};
// The server's reason starts "NO TRADE — "; the verdict headline carries
// that, so the explanation under it doesn't repeat it.
const fxReason = reason => plainCopy(String(reason || '').replace(/^NO TRADE\s*—\s*/, ''));
// A one-line verdict from the readings and the server's gates, used for the
// card headline and every row of the checks list, so the two can't disagree.
// A missing reading (feed skip, unpublished candle) is its own verdict,
// taken from the server's reason rather than dressed up as a no-trade.
const fxVerdict = (v, gates) => {
  if (v.suppressed) return { kind: 'suppressed',
    text: `Suppressed — ${v.tierName || 'Strong'} ${v.suppressedDirection || ''} not counted in this market window`.replace(/\s+/g, ' ') };
  const direction = v.direction || v.signal?.direction;
  if (direction) return { kind: direction.toLowerCase(),
    text: `${v.tierName || v.signal?.tierName || 'Strong'} ${direction} ${direction === 'CALL' ? '⬆' : '⬇'} — RSI ${v.rsi ?? '—'}` };
  if (v.rsi == null) return { kind: 'no-reading',
    text: `No reading — ${fxReason(v.reason).split('. ')[0].replace(/\.$/, '') || 'the feed gave nothing usable'}` };
  if (v.rsi > 35 && v.rsi < 65) return { kind: 'no-trade',
    text: `No trade — RSI ${v.rsi}, needs ≤35 or ≥65 for any tier` };
  if (!(v.volRatio > gates.volRatioMin)) return { kind: 'no-trade',
    text: `No trade — RSI ${v.rsi} is stretched, but volatility ${v.volRatio ?? '—'} needs > ${gates.volRatioMin}` };
  return { kind: 'no-trade', text: `No trade — RSI ${v.rsi}` };
};
const fxDistance = rsi => rsi <= 25 ? 'in Strong CALL territory (RSI ≤25)'
  : rsi <= 30 ? 'in Standard CALL territory (RSI 26–30)'
  : rsi <= 35 ? 'in Frequent CALL territory (RSI 31–35)'
  : rsi >= 75 ? 'in Strong PUT territory (RSI ≥75)'
  : rsi >= 70 ? 'in Standard PUT territory (RSI 70–74)'
  : rsi >= 65 ? 'in Frequent PUT territory (RSI 65–69)'
  : `${rsi - 35} points from a Frequent CALL trigger (≤35) · ${65 - rsi} from a Frequent PUT (≥65)`;
// Three tier bands each side, same colours as crypto: deep green Strong,
// light green-yellow Standard, yellow Frequent.
const ForexRsiGauge = ({ rsi }) => <div className="rsi-gauge" role="img"
  aria-label={`RSI ${rsi}. Strong needs 25 or below for a CALL, 75 or above for a PUT; Standard 26–30 or 70–74; Frequent 31–35 or 65–69.`}>
  <span className="rsi-band t1" style={{ left: '0%', width: '25%' }}/>
  <span className="rsi-band t2" style={{ left: '25%', width: '5%' }}/>
  <span className="rsi-band t3" style={{ left: '30%', width: '5%' }}/>
  <span className="rsi-band t3" style={{ left: '65%', width: '5%' }}/>
  <span className="rsi-band t2" style={{ left: '70%', width: '5%' }}/>
  <span className="rsi-band t1" style={{ left: '75%', width: '25%' }}/>
  <span className="rsi-marker" style={{ left: `${Math.max(0, Math.min(100, rsi))}%` }}/>
</div>;
// The countdown tells the truth about the +35s poll (and the one bounded
// +50s retry for an unpublished candle). A timer that hits zero
// at the boundary and then shows the old verdict for another 40 seconds
// reads as broken, so this counts to when the next verdict is expected and
// says "checking" during the gap, always naming which boundary the cards
// below still show.
function ForexClock({ forex, now }) {
  if (!['active', 'rollover'].includes(forex.state)) return null;
  const BOUNDARY = 5 * 60000;
  const poll = (forex.pollDelaySeconds ?? 35) * 1000;
  const current = Math.floor(now / BOUNDARY) * BOUNDARY;
  const lastAt = forex.lastBoundaryAt ? Date.parse(forex.lastBoundaryAt) : null;
  const showing = lastAt != null
    ? `the cards below still show the ${fxWhen(lastAt, now)} WAT verdict`
    : 'no verdict has landed yet';
  const nextLine = boundary => <>Next check <strong>{fxWhen(boundary, now)} WAT</strong> ·
    verdict expected about {wat(boundary + poll)}, in <strong>{countdown(boundary + poll - now)}</strong></>;
  let line;
  if (lastAt != null && lastAt >= current) {
    line = <>{nextLine(current + BOUNDARY)}. Twelve Data publishes the closed candle
      late, sometimes past 35 seconds, so the engine polls at +{forex.pollDelaySeconds ?? 35}s
      and retries once at +{forex.retryDelaySeconds ?? 50}s only if a pair's candle is still
      unpublished. This page refreshes every 10 seconds.</>;
  } else if (now < current + poll) {
    line = <>Boundary <strong>{fxWhen(current, now)} WAT</strong> reached — waiting for Twelve Data
      to publish the closed candle. The engine polls at {wat(current + poll)},
      in <strong>{countdown(current + poll - now)}</strong>; until that verdict lands, {showing}.</>;
  } else if (now < current + poll + 2 * 60000) {
    line = <><strong>Checking the {fxWhen(current, now)} WAT boundary now…</strong> The candle poll
      was due at {wat(current + poll)} and this page refreshes every 10 seconds, so a landed verdict
      appears here within seconds of it. For now, {showing}.</>;
  } else {
    line = <>The {fxWhen(current, now)} WAT verdict hasn't landed yet — a late scheduler ping
      still checks this boundary, and an unpublished candle gets one bounded retry, so this
      usually lands within the minute. {nextLine(current + BOUNDARY)}; until then, {showing}.</>;
  }
  return <p className="forex-clock">{line}
    {forex.checkedAt && lastAt != null
      ? <> Last check ran {wat(forex.checkedAt)} WAT{forex.lastPollDelaySeconds != null ? ` (+${forex.lastPollDelaySeconds}s past its boundary)` : ''}.</>
      : null}
  </p>;
}
// Two-loss adaptation (core instruction): the state is always visible —
// normal with the current chain count, or protection with its trigger,
// what changed, and the exit condition. Absence here would read as the
// instruction having been dropped again.

const dailySegments = [
  ['combinedDelivered', 'Combined delivered'],
  ['cryptoDelivered', 'Crypto delivered'],
  ['cryptoShadow', 'Crypto shadow'],
  ['forexDelivered', 'Forex delivered'],
  ['forexShadow', 'Forex shadow'],
];
const dailyDate = value => new Intl.DateTimeFormat('en-GB',
  { timeZone: 'UTC', weekday: 'short', day: '2-digit', month: 'short', year: 'numeric' })
  .format(new Date(`${value}T12:00:00Z`));
const dailyUnits = value => {
  const n = Number(value || 0);
  if (n < 0) return `minus ${Math.abs(n).toFixed(2)}`;
  if (n > 0) return `plus ${n.toFixed(2)}`;
  return '0.00';
};
const dailyFactor = t => t.profitFactor == null
  ? (t.grossProfitUnits > 0 ? 'no losses' : 'not applicable')
  : t.profitFactor.toFixed(3);

export function DailySection({ daily }) {
  const [segment, setSegment] = useState('combinedDelivered');
  if (!daily?.days?.length) return null;
  const total = daily.totals?.[segment];
  const label = dailySegments.find(([key]) => key === segment)?.[1] || segment;
  const row = (day, t, heading) => <tr key={day}>
    <th scope="row">{heading}</th>
    <td className="num">{t.won}</td><td className="num">{t.lost}</td>
    <td className="num">{t.draws}</td>
    <td className="num">{t.winRate == null ? 'none settled' : pct(t.winRate)}</td>
    <td className="num">{t.grossProfitUnits.toFixed(2)}</td>
    <td className="num">{t.grossLossUnits.toFixed(2)}</td>
    <td className="num">{dailyFactor(t)}</td>
    <td className={`num ${t.netUnits > 0 ? 'net-up' : t.netUnits < 0 ? 'net-down' : ''}`}>{dailyUnits(t.netUnits)}</td>
  </tr>;
  return <section aria-label="Daily profit and loss" className="binary-card daily-breakdown">
    <div className="binary-line">
      <h2>Daily profit and loss</h2>
      <span className="binary-waiting">Lagos calendar days by settlement time</span>
    </div>
    <p className="accounting-hint">{daily.definition} This is the paper record at a flat
      stake of 1 unit per signal and 80 percent payout. It is not your account result.</p>
    <div className="daily-segment-buttons" role="group" aria-label="Choose daily segment">
      {dailySegments.map(([key, text]) => <button key={key} type="button"
        aria-pressed={segment === key} onClick={() => setSegment(key)}>{text}</button>)}
    </div>
    <div className="record-table-wrap daily-table-wrap">
      <h3>{label} from {dailyDate(daily.period.from)} to {dailyDate(daily.period.to)}</h3>
      <table className="record-table daily-table">
        <thead><tr><th scope="col">Day</th><th scope="col" className="num">Won</th>
          <th scope="col" className="num">Lost</th><th scope="col" className="num">Draws</th>
          <th scope="col" className="num">Win rate</th>
          <th scope="col" className="num">Gross profit units</th>
          <th scope="col" className="num">Gross loss units</th>
          <th scope="col" className="num">Profit factor</th>
          <th scope="col" className="num">Net units</th></tr></thead>
        <tbody>{daily.days.map(day => row(day.date, day[segment], dailyDate(day.date)))}</tbody>
        {total && <tfoot>{row('total', total, 'Period total')}</tfoot>}
      </table>
    </div>
    {total?.tiers && <div className="record-table-wrap daily-table-wrap">
      <h3>{label} tier split for the period</h3>
      <table className="record-table daily-table">
        <thead><tr><th scope="col">Tier</th><th scope="col" className="num">Won</th>
          <th scope="col" className="num">Lost</th><th scope="col" className="num">Draws</th>
          <th scope="col" className="num">Win rate</th>
          <th scope="col" className="num">Gross profit units</th>
          <th scope="col" className="num">Gross loss units</th>
          <th scope="col" className="num">Profit factor</th>
          <th scope="col" className="num">Net units</th></tr></thead>
        <tbody>{[['strong', 'Strong'], ['standard', 'Standard'], ['frequent', 'Frequent']]
          .map(([key, text]) => row(key, total.tiers[key], text))}</tbody>
      </table>
    </div>}
    <p className="accounting-hint">Forex delivered starts on 29 Dec 2026. Earlier forex
      signals remain in forex shadow. Rollover signals stay out of every daily total.</p>
  </section>;
}

export function AdaptationSection({ adaptation, now = Date.now() }) {
  if (!adaptation) return null;
  const active = adaptation.mode === 'protection';
  const ep = adaptation.activeEpisode;
  const replay = adaptation.replay;
  return <section aria-label="Two-loss adaptation" className="binary-card adaptation">
    <div className="binary-line">
      <h2>Two-loss adaptation</h2>
      <span className={`forex-state ${active ? 'state-rollover' : 'state-active'}`}>
        {active ? 'PROTECTION — Strong only' : 'Normal feed'}
      </span>
    </div>
    {adaptation.markets && <p className="accounting-hint">
      Crypto: <strong>{adaptation.markets.crypto.mode === 'protection' ? 'protection, Strong only' : 'normal feed'}</strong>.
      {' '}Forex: <strong>{adaptation.markets.forex.mode === 'protection' ? 'protection, Strong only' : 'normal feed'}</strong>.
      Each market adapts after its own two delivered losses, so one market cannot starve the other.
      {adaptation.combinedDelivered && <> Combined delivered record: {adaptation.combinedDelivered.won} won,
      {' '}{adaptation.combinedDelivered.lost} lost.</>}
    </p>}
    {active && ep ? <>
      <p role="status"><strong>Protection since {watShort(ep.triggeredAt)} WAT</strong>
        {' '}({fxAge(now - Date.parse(ep.triggeredAt))}) after two consecutive delivered losses
        {ep.triggerCombos?.length ? <> on {ep.triggerCombos.join(', ').replaceAll('|', ' ')}</> : null}.
        Standard and Frequent are shadow-logged, not delivered; only Strong signals that pass the
        chart-structure reading go out, at most one per boundary, and the trigger combinations are cooled down.</p>
      <p className="accounting-hint">Exit: {adaptation.exitCondition}
        {' '}Protection record so far: {ep.protectionDelivered.won}W–{ep.protectionDelivered.lost}L
        {ep.protectionDelivered.draws ? `–${ep.protectionDelivered.draws}D` : ''} delivered.</p>
    </> : <p role="status">Consecutive delivered losses: <strong>{adaptation.consecutiveDeliveredLosses} of {adaptation.triggerLossesNeeded}</strong>.
      At two, delivery automatically drops to Strong only under a tighter chart-structure reading —
      the feed that produced the losses never continues unchanged. A draw breaks the chain.</p>}
    <p className="accounting-hint">{adaptation.honestLimit}</p>
    {replay?.baseline?.delivered > 0 && <p className="accounting-hint">
      Replay over the delivered record: baseline {replay.baseline.delivered} delivered,
      longest loss chain {replay.baseline.maxChain}, {units(replay.baseline.units)} units;
      with protection {replay.adapted.delivered} delivered ({replay.frequencyCost}% fewer),
      longest chain {replay.adapted.maxChain}, {units(replay.adapted.units)} units,
      across {replay.adapted.episodes} episodes. {replay.note}</p>}
    <p className="accounting-hint">{adaptation.episodeCount} adaptation episode{adaptation.episodeCount === 1 ? '' : 's'} on record;
      every trigger, its market context, settlement check and outcome is kept in the learning ledger,
      and technique records are shrunk toward baseline so two trades can never promote or demote anything.</p>
  </section>;
}

export function ForexSection({ forex, now = Date.now() }) {
  if (!forex) return null;
  const stateLabel = { 'awaiting-feed': 'Awaiting data feed', closed: 'Market closed',
    rollover: 'Daily rollover', active: 'Live — Telegram behind your switch' }[forex.state] || forex.state;
  const p = forex.promotion;
  const progress = Math.min(100, p.settled / p.needed * 100);
  // Gates, history and staleness all come from the server; the fallbacks
  // only cover a payload from before this change, never a second copy of
  // the rule worth trusting.
  const gates = forex.gates || { rsiCall: 25, rsiPut: 75, volRatioMin: 1.2 };
  const checks = forex.verdictHistory || [];
  const lastAt = forex.lastBoundaryAt ? Date.parse(forex.lastBoundaryAt) : null;
  const stale = lastAt != null && (forex.state === 'closed'
    || now - lastAt >= (forex.staleAfterMinutes ?? 15) * 60000);
  return <section aria-label="Forex signals" className="binary-card forex-shadow">
    <div className="binary-line">
      <h2>Forex — live to Telegram, behind your switch</h2>
      <span className={`forex-state state-${forex.state}`}>{stateLabel}</span>
    </div>
    <p className="accounting-hint">
      GBP/USD and USD/JPY run all day and EUR/GBP in its home-market hours — the same three tiers
      as crypto, Strong, Standard and Frequent, colour-coded, each with its own measured label.
      GBP/USD and USD/JPY tiers sit <strong>below the 55.6% break-even</strong> on the full
      January–November sample and say so on their cards; EUR/GBP's window cells sit above it.
      You approved Telegram delivery on 29 December knowing the forward record was below
      break-even: fresh signals go to Telegram while your switch is on, anything stale,
      recovered or protection-blocked is shadow-logged with its reason, never sent late.
    </p>
    <p className="forex-feed-note" role="status">{forex.feedNote}
      {forex.state === 'closed' && forex.reopensAt ? ` Trading reopens ${watShort(forex.reopensAt)} WAT.` : ''}
    </p>
    {forex.feedHealth && forex.state !== 'awaiting-feed' && <p className="forex-feed-health" role="status">
      Feed health today (UTC): {forex.feedHealth.boundariesChecked} boundaries checked ·{' '}
      {forex.feedHealth.unpublished} unpublished at first poll ·{' '}
      {forex.feedHealth.recovered} recovered on the bounded retry ·{' '}
      {forex.feedHealth.retried} of {forex.retryDailyCap ?? 70} retry credits used
      {forex.feedHealth.missedBoundaries ? ` · ${forex.feedHealth.missedBoundaries} boundaries missed, ${forex.feedHealth.recoveredBoundaries || 0} recovered after the fact` : ' · no boundaries missed'}
      {forex.feedHealth.timeouts ? ` · ${forex.feedHealth.timeouts} timeouts` : ''}
      {forex.feedHealth.errors ? ` · ${forex.feedHealth.errors} feed errors` : ''}
      {forex.feedHealth.lastMissAt ? ` · last missed candle ${fxWhen(forex.feedHealth.lastMissAt, now)} WAT` : ' · no missed candles'}.
    </p>}

    <ForexClock forex={forex} now={now}/>
    {stale && <p className="forex-stale" role="status">
      <strong>Last readings: {fxWhen(lastAt, now)} WAT, {fxAge(now - lastAt)}.</strong>{' '}
      {forex.state === 'closed'
        ? 'The market has been closed since, so the cards keep the final checks before the close, with their age on them — nothing here poses as a live price.'
        : `No boundary verdict has landed in the last ${forex.staleAfterMinutes ?? 15} minutes, which usually means scheduler pings or the feed are missing windows. The cards keep the last real readings instead of blanking, and the next landed boundary replaces them.`}
    </p>}
    {forex.expected?.note && forex.state !== 'awaiting-feed'
      && <p className="forex-expected">{forex.expected.note}</p>}

    <div className="forex-grid">
      {forex.pairs.map(pair => {
        const live = pair.signal?.expiresAt && Date.parse(pair.signal.expiresAt) > now;
        const verdict = lastAt != null && (pair.signal || pair.reason || pair.rsi != null)
          ? fxVerdict(pair, gates) : null;
        const atrPass = pair.volRatio != null && pair.volRatio > gates.volRatioMin;
        return <article key={pair.pair}
        className={`forex-pair ${pair.signal ? pair.signal.direction.toLowerCase() : ''}`}
        style={pair.signal?.indicator ? { borderColor: pair.signal.indicator.border, boxShadow: `inset 0 6px 0 ${pair.signal.indicator.fill}` } : undefined}>
        <div className="binary-line">
          <strong>{pair.pair}</strong>
          {pair.signal && live
            ? <span className="binary-direction">{pair.signal.direction} {pair.signal.direction === 'CALL' ? '⬆' : '⬇'}</span>
            : <span className="binary-waiting">{forex.state === 'closed' ? 'MARKET CLOSED'
              : forex.state === 'awaiting-feed' ? 'AWAITING FEED'
              : pair.signal ? `${pair.signal.direction} · expired`
              : verdict ? (stale ? 'LAST: NO TRADE' : 'NO TRADE') : 'WAITING FOR FIRST CHECK'}</span>}
        </div>

        {verdict ? <div className={`forex-verdict ${verdict.kind}`}>
          <p className="forex-verdict-head">
            <span>{fxWhen(lastAt, now)} WAT verdict{stale ? ` · ${fxAge(now - lastAt)}` : ''}</span>
            <strong>{verdict.text}</strong>
          </p>
          {pair.signal
            ? <p className="forex-verdict-why">
                {pair.signal.delivered
                  ? `Sent to Telegram${pair.signal.deliveryAgeSeconds != null ? ` at ${pair.signal.deliveryAgeSeconds}s old` : ''} — enter within about 15 seconds or skip it.`
                  : `Shadow-logged, not sent${pair.signal.deliveryNote ? `: ${pair.signal.deliveryNote}` : ''}.`}
                {pair.signal.expiresAt ? (live
                  ? ` Expires ${wat(pair.signal.expiresAt)} WAT (${countdown(Date.parse(pair.signal.expiresAt) - now)} left); settlement lands with the next boundary's series.`
                  : ` It expired ${fxWhen(pair.signal.expiresAt, now)} WAT, so this is the last check's record, not a trade still open.`) : ''}</p>
            : pair.reason ? <p className="forex-verdict-why">{fxReason(pair.reason)}</p> : null}
        </div>
        : forex.state === 'awaiting-feed' ? null
        : <div className="forex-verdict no-reading">
            <p className="forex-verdict-head"><span>No check yet</span>
              <strong>{forex.state === 'closed'
                ? 'No readings were saved before the close'
                : 'The first verdict lands with the next boundary'}</strong></p>
            <p className="forex-verdict-why">{forex.state === 'closed'
              ? `Checking resumes when trading reopens${forex.reopensAt ? ` ${watShort(forex.reopensAt)} WAT` : ''}, one verdict per five-minute boundary.`
              : 'The engine checks every five-minute boundary and records a verdict either way — a no-trade with its reason, or a signal.'}</p>
          </div>}

        {pair.rsi != null && <div className="rsi-block">
          <p className="rsi-line"><span>RSI</span><strong>{pair.rsi}</strong>
            <small>{pair.candleCloseAt ? `at the ${fxWhen(pair.candleCloseAt, now)} close` : 'at the last close'} · {fxDistance(pair.rsi, gates)}</small></p>
          <ForexRsiGauge rsi={pair.rsi}/>
          <p className="rsi-scale"><span>0</span><span>{gates.rsiCall}</span><span>50</span><span>{gates.rsiPut}</span><span>100</span></p>
        </div>}
        {pair.volRatio != null && <div className={`forex-gate ${atrPass ? 'pass' : 'fail'}`}>
          <p className="forex-gate-line"><span>Volatility gate</span><strong>{pair.volRatio}</strong>
            <small>{atrPass ? `passes — ATR14/ATR60 > ${gates.volRatioMin}` : `fails — ATR14/ATR60 needs > ${gates.volRatioMin}`}</small></p>
          <div className="forex-atr-bar" role="img"
            aria-label={`Volatility ratio ${pair.volRatio}, ${atrPass ? 'above' : 'not above'} the ${gates.volRatioMin} gate.`}>
            <span className="forex-atr-fill" style={{ width: `${Math.min(100, pair.volRatio / (gates.volRatioMin * 2) * 100)}%` }}/>
            <span className="forex-atr-mark"/>
          </div>
          <p className="rsi-scale"><span>0</span><span>{gates.volRatioMin} gate</span><span>{(gates.volRatioMin * 2).toFixed(1)}+</span></p>
        </div>}
        {pair.price != null && <p className="forex-reading">
          <strong>{fxPrice(pair.price, pair.digits)}</strong>
          {pair.candleCloseAt ? ` · candle closed ${wat(pair.candleCloseAt)} WAT` : ''}
          {pair.regime?.label ? ` · ${pair.regime.label} (context only)` : ''}
          {stale ? ` · ${fxAge(now - lastAt)}` : ''}
        </p>}

        <div className="forex-tiers">
          {(pair.tiers || []).map(t => <div key={t.tier} className="forex-tier-row">
            <span className="tier-tag" style={{ background: t.indicator.fill, color: t.indicator.text, borderColor: t.indicator.border }}>
              Tier {t.tier} {t.name}</span>
            <strong>{pct(t.measured.winRate)}</strong>
            {t.belowBreakEven && <span className="binary-below forex-below">below break-even</span>}
            <small>{t.rsiLabel} · {t.measured.n} backtested · holdout {pct(t.measured.holdout)} · about {t.measured.perDay}/day · forward {record(t.record)}</small>
          </div>)}
        </div>
        <dl className="tier-facts">
          <div><dt>Forward record</dt><dd>{record(pair.record)} across all tiers</dd></div>
        </dl>
        {pair.signal && <ul className="binary-reasons">{pair.signal.reasons.map(r => <li key={r}>{r}</li>)}</ul>}
      </article>; })}
    </div>

    {(checks.length > 0 || ['active', 'rollover'].includes(forex.state)) && <div className="forex-checks">
      <div className="binary-line">
        <strong>Recent boundary checks</strong>
        <span className="binary-waiting">one verdict per pair, every 5 minutes · newest first</span>
      </div>
      {checks.length ? <ul className="forex-check-list">
        {checks.map(check => <li key={check.boundaryAt}>
          <span className="forex-check-time">{fxWhen(check.boundaryAt, now)}<small>WAT</small></span>
          {check.pairs.map(v => { const verdict = fxVerdict(v, gates);
            return <span key={v.pair} className={`forex-check-pair ${verdict.kind}`}>
              <strong>{v.pair}</strong> {verdict.text}
              {v.latePoll ? <span className="binary-shadow">recovered on retry</span> : ''}
              {v.rollover ? <span className="binary-shadow">rollover</span> : ''}
            </span>; })}
        </li>)}
      </ul>
      : <p className="accounting-hint">No boundary checks in this list yet. It fills on its own from the next landed boundary — up to twelve checks, an hour of the engine's work, no-trades included.</p>}
    </div>}

    <div className="forex-promotion">
      <div className="binary-line">
        <strong>Telegram delivery — approved 29 December</strong>
        <span className="binary-waiting">{p.settled} settled forward · break-even {p.breakEven}%</span>
      </div>
      <div className="forex-progress" role="progressbar" aria-valuenow={p.settled} aria-valuemin="0" aria-valuemax={p.needed}
        aria-label={`${p.settled} of ${p.needed} settled forward signals`}>
        <span style={{ width: `${progress}%` }}/>
      </div>
      <p className="accounting-hint">
        {forex.record.n
          ? <>Forward record so far: <strong>{record(forex.record)}</strong>{forex.pending ? ` · ${forex.pending} pending settlement` : ''}. </>
          : 'No settled forward signals yet. '}
        {p.criteria}
        {forex.deliveredRecord && <> Delivered record: <strong>{record(forex.deliveredRecord)}</strong>;
          shadow-only record: <strong>{record(forex.shadowRecord)}</strong> — counted separately,
          never blended.</>}
      </p>
      <div className="record-grid">
        <RecordTable title="By signal tier (forward)" entries={Object.fromEntries(
          Object.entries(forex.byTier || {}).map(([k, v]) =>
            [{ 1: 'Tier 1 Strong', 2: 'Tier 2 Standard', 3: 'Tier 3 Frequent' }[k] || k, v]))}/>
      </div>
      <p className="accounting-hint">Settled forward per tier: Strong{' '}
        {forex.byTier?.[1]?.promotion?.settled ?? 0}, Standard{' '}
        {forex.byTier?.[2]?.promotion?.settled ?? 0}, Frequent{' '}
        {forex.byTier?.[3]?.promotion?.settled ?? 0}. Two delivered losses in a row in
        forex trigger Strong only protection in forex. Each market protects itself,
        so crypto losses no longer silence forex and forex losses no longer silence crypto.</p>
      {forex.rolloverLog?.n > 0 && <p className="accounting-hint">Rollover log, kept separate: {record(forex.rolloverLog)}. {forex.rolloverLog.note}</p>}
    </div>

    <p className="accounting-warning">{forex.otcNote}</p>

    {forex.history?.length > 0 && <>
      <div className="binary-line"><strong>Recent forex signals</strong>
        <span className="binary-waiting">settled on the exact expiry candle</span></div>
      <ul className="binary-history forex-history">
        {forex.history.slice(0, 10).map((h, i) => <li key={i}>
          <span className="hist-asset"><strong>{h.asset}</strong> {h.direction}</span>
          <span className="hist-tier"><span className="tier-tag">{{ 'forex-fade-1m-t2': 'Standard', 'forex-fade-1m-t3': 'Frequent' }[h.setup] || 'Strong'} · {h.measured_win_rate}% full sample</span>
            <span className="binary-shadow">{h.delivered ? 'sent to Telegram' : 'shadow'}</span>{h.rollover ? <span className="binary-shadow">rollover</span> : ''}</span>
          <span className="hist-meta">RSI {h.rsi ?? '—'}</span>
          <span className="hist-time">{watShort(h.window_start)} WAT</span>
          <span className={h.result ? `hist-result binary-result ${h.result}` : 'hist-result binary-waiting'}>
            {h.result === 'won' ? 'WIN' : h.result === 'lost' ? 'LOSE' : h.result ? 'DRAW' : 'pending'}
          </span>
        </li>)}
      </ul>
    </>}

    <details className="how-it-works"><summary>What didn't earn a place, and why</summary>
      <ul className="binary-reasons">
        {forex.rejected.map(r => <li key={r.pair}><strong>{r.pair}:</strong> {r.reason}</li>)}
        <li><strong>Rollover:</strong> {forex.rolloverLog.note}</li>
      </ul>
      <p className="accounting-hint">{forex.sampleNote}</p>
    </details>
  </section>;
}

// Chart-structure shadow: levels, structure and one pre-registered
// level-fade rule, read from the same 1-minute candles at the same
// boundaries. Shadow only — never Telegram, never a gate on live tiers.
export function ChartSection({ chart, now = Date.now() }) {
  if (!chart) return null;
  const p = chart.promotion;
  const progress = Math.min(100, p.settled / p.needed * 100);
  const lastAt = chart.lastBoundaryAt ? Date.parse(chart.lastBoundaryAt) : null;
  const stale = lastAt != null && now - lastAt >= (chart.staleAfterMinutes ?? 15) * 60000;
  const levelLine = (label, level) => level
    ? `${label} ${num(level.price)} · ${level.touches} touch${level.touches === 1 ? '' : 'es'}${level.tested ? ' (tested)' : ''} · ${level.distanceAtr}×ATR away · last touch ${level.minutesAgo} min ago`
    : `${label}: none in the 180-candle window`;
  return <section aria-label="Chart structure shadow" className="binary-card forex-shadow chart-shadow">
    <div className="binary-line">
      <h2>Chart structure — shadow, proving itself</h2>
      <span className="forex-state state-active">Shadow</span>
    </div>
    <p className="accounting-hint">
      Voltron now reads the chart every boundary: swing highs and lows, support and resistance
      levels clustered by touches, market structure (HH/HL/LH/LL), breaks of structure,
      Bollinger position and VWAP deviation — all from 1-minute candles, matching the 1-minute
      expiry. One rule is traded in shadow only: <strong>{chart.rule}</strong> Backtest before
      launch: train 52.6% (n=310), holdout 59.1% (n=337), pooled 56.0% — that swing is a noise
      warning, not proof, so the forward record decides. Nothing here goes to Telegram.
    </p>
    {lastAt == null
      ? <p className="forex-feed-note" role="status">Awaiting the first boundary verdict. It lands with the next 5-minute boundary cycle, one reading per asset, no-trades included.</p>
      : <p className="forex-feed-health" role="status">
          Last boundary verdict {fxWhen(lastAt, now)} WAT{stale ? ` · ${fxAge(now - lastAt)} — readings below keep their age, nothing poses as live` : ''}
          {chart.missedBoundaries ? ` · ${chart.missedBoundaries} boundaries missed inside the kept history` : ' · no boundaries missed in the kept history'}.
        </p>}
    <div className="forex-grid">
      {(chart.assets || []).map(asset => {
        const r = asset.reading;
        return <article key={asset.pair}
          className={`forex-pair ${asset.direction ? asset.direction.toLowerCase() : ''}`}
          style={asset.direction ? { borderColor: chart.indicator.border, boxShadow: `inset 0 6px 0 ${chart.indicator.fill}` } : undefined}>
          <div className="binary-line">
            <strong>{asset.pair}</strong>
            {asset.direction
              ? <span className="binary-direction">{asset.direction} {asset.direction === 'CALL' ? '⬆' : '⬇'} · shadow</span>
              : <span className="binary-waiting">{r ? 'NO TRADE' : 'NO READING'}</span>}
          </div>
          {r ? <>
            <p className="forex-reading"><strong>{num(r.price)}</strong>
              {` · RSI ${r.rsi} · volatility ${r.volRatio ?? '—'} · ${r.regimeLabel}`}</p>
            <ul className="binary-reasons chart-readings">
              <li>{levelLine('Resistance', r.resistance)}</li>
              <li>{levelLine('Support', r.support)}</li>
              <li>Structure {r.structure.sequence || 'unformed'} ({r.structure.bias})
                {r.structure.bos ? ` · break of structure ${r.structure.bos}${r.structure.choch ? ' — change of character' : ''}` : ' · no break'}
                {` · ${r.swingHighs} swing highs, ${r.swingLows} swing lows`}</li>
              <li>Bollinger %B {r.bollinger.percentB ?? '—'} (z {r.bollinger.z ?? '—'}) · VWAP deviation {r.vwapDeviationAtr ?? '—'}×ATR</li>
            </ul>
            {asset.reason && <p className="accounting-hint">{plainCopy(asset.reason)}</p>}
          </> : <p className="accounting-hint">{plainCopy(asset.reason || 'No reading this boundary.')}</p>}
        </article>;
      })}
    </div>
    {(chart.verdictHistory || []).length > 0 && <div className="forex-checks">
      <div className="binary-line">
        <strong>Recent boundary checks</strong>
        <span className="binary-waiting">one verdict per asset, every 5 minutes · newest first</span>
      </div>
      <ul className="forex-check-list chart-check-list">
        {chart.verdictHistory.map(check => <li key={check.boundaryAt}>
          <span className="forex-check-time">{fxWhen(check.boundaryAt, now)}<small>WAT</small></span>
          {check.assets.map(v => <span key={v.pair}
            className={`forex-check-pair ${v.direction ? v.direction.toLowerCase() : v.reading ? '' : 'no-reading'}`}>
            <strong>{v.pair}</strong>{' '}
            {v.direction ? `${v.direction} (shadow)`
              : v.reading ? `No trade — structure ${v.reading.structure.sequence || 'unformed'}`
              : 'No reading'}
          </span>)}
        </li>)}
      </ul>
    </div>}
    <div className="forex-promotion">
      <div className="binary-line">
        <strong>Path to Telegram</strong>
        <span className="binary-waiting">{p.settled} of {p.needed} settled · break-even {p.breakEven}%</span>
      </div>
      <div className="forex-progress" role="progressbar" aria-valuenow={p.settled} aria-valuemin="0" aria-valuemax={p.needed}
        aria-label={`${p.settled} of ${p.needed} settled chart shadow signals`}>
        <span style={{ width: `${progress}%` }}/>
      </div>
      <p className="accounting-hint">
        {chart.record.n
          ? <>Forward record so far: <strong>{record(chart.record)}</strong>{chart.pending ? ` · ${chart.pending} pending settlement` : ''}. </>
          : 'No settled shadow signals yet. '}
        {p.eligible
          ? 'The bar is cleared — this has earned a promotion decision, and that decision is yours. Nothing switched itself on.'
          : p.criteria}
      </p>
      <div className="record-grid">
        <RecordTable title="By asset (shadow)" entries={chart.byAsset}/>
      </div>
    </div>
    <p className="accounting-warning">{chart.note}</p>
    {chart.history?.length > 0 && <>
      <div className="binary-line"><strong>Recent shadow signals</strong>
        <span className="binary-waiting">settled on the exact expiry candle</span></div>
      <ul className="binary-history forex-history">
        {chart.history.map((h, i) => <li key={i}>
          <span className="hist-asset"><strong>{h.asset}</strong> {h.direction}</span>
          <span className="hist-tier"><span className="tier-tag">level fade</span>
            <span className="binary-shadow">shadow</span></span>
          <span className="hist-meta">RSI {h.rsi ?? '—'}</span>
          <span className="hist-time">{watShort(h.window_start)} WAT</span>
          <span className={h.result ? `hist-result binary-result ${h.result}` : 'hist-result binary-waiting'}>
            {h.result === 'won' ? 'WIN' : h.result === 'lost' ? 'LOSE' : h.result ? 'DRAW' : 'pending'}
          </span>
        </li>)}
      </ul>
    </>}
  </section>;
}

export default function BinaryTrader() {
  const [data, setData] = useState(null);
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState('');
  const [now, setNow] = useState(Date.now());
  const savingRef = useRef(false);

  const load = useCallback(async () => {
    try {
      const response = await fetch('/api/binary/signals', { credentials: 'same-origin' });
      const body = await response.json();
      if (!response.ok) throw new Error(body.error || 'Signals unavailable');
      // A poll that lands mid-save must not flicker the switch back.
      setData(previous => savingRef.current && previous
        ? { ...body, settings: previous.settings } : body);
      setError('');
    } catch (e) { setError(e.message); }
  }, []);

  useEffect(() => {
    load();
    const timer = setInterval(load, 10000);
    const clock = setInterval(() => setNow(Date.now()), 1000);
    return () => { clearInterval(timer); clearInterval(clock); };
  }, [load]);

  const save = async patch => {
    savingRef.current = true; setSaving(true); setSaveError('');
    try {
      const response = await fetch('/api/binary/settings', {
        method: 'PUT', credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(patch),
      });
      const body = await response.json();
      if (!response.ok) throw new Error(body.error || 'The switch didn\'t save.');
      setData(previous => previous ? { ...previous, settings: body.settings } : previous);
    } catch (e) { setSaveError(e.message); }
    finally { savingRef.current = false; setSaving(false); }
  };

  const settings = data?.settings || { enabled: false, frequentTier: true };
  const tiers = data?.tiers || [];
  const frequent = tiers[2];
  const nextBoundary = data ? new Date(data.nextBoundaryAt).getTime() : null;
  // The server's next boundary can age between polls; roll it forward so
  // the countdown never sits at 0:00 looking broken.
  const boundary = nextBoundary == null ? null
    : nextBoundary + Math.max(0, Math.ceil((now + 1 - nextBoundary) / 300000)) * 300000;

  return <section className="binary-trader">
    <header className="match-header">
      <div>
        <h1>Binary Expert Trader</h1>
        <p>1-minute signals in three measured tiers, fired only at 5-minute boundaries.</p>
      </div>
      <div className="match-header-status">
        <span role="status">{data
          ? `Next signal boundary ${wat(boundary)} WAT · in ${countdown(boundary - now)}${data.lastCycle?.minuteAt ? ` · last minute cycle ${wat(data.lastCycle.minuteAt)}` : ''}`
          : 'Loading signals…'}</span>
        <button className="outline-button" onClick={load}>Refresh</button>
      </div>
    </header>
    {error && <p role="alert">{error}</p>}
    {data && <>
      {(() => { const liveSignals = data.assets.filter(a => a.signal && (!a.signal.expiresAt || new Date(a.signal.expiresAt) > now));
        return liveSignals.length ? <section className="signal-banner" aria-label="Live signals" aria-live="polite">
          {liveSignals.map(a => <div key={a.pair} className={`signal-banner-row ${a.signal.direction.toLowerCase()}`}
            style={a.signal.indicator ? { boxShadow: `inset 6px 0 0 ${a.signal.indicator.fill}` } : undefined}>
            <span className="signal-asset">{a.pair}</span>
            <strong className="signal-direction">{a.signal.direction} {a.signal.direction === 'CALL' ? '⬆' : '⬇'}</strong>
            <TierBadge tier={a.signal.tier} tierName={a.signal.tierName} indicator={a.signal.indicator} confidencePercent={a.signal.confidencePercent}/>
            {a.signal.belowBreakEven && <span className="binary-below">below break-even at 80%</span>}
            <span className="signal-clock">{a.signal.expiresAt
              ? <><b>{countdown(new Date(a.signal.expiresAt) - now)}</b> left · expires {wat(a.signal.expiresAt)} WAT</>
              : '1-minute expiry'}</span>
          </div>)}
          <p className="signal-banner-note">You place the trade yourself — nothing is traded for you.</p>
        </section> : null; })()}

      <section aria-label="Trader switch" className={`binary-switch ${settings.enabled ? 'is-on' : 'is-off'}`}>
        <div className="binary-switch-main">
          <div>
            <strong className="binary-switch-state">Trader is {settings.enabled ? 'ON' : 'OFF'}</strong>
            <p className="switch-line">{settings.enabled
              ? 'Signals go to your Telegram the moment a boundary produces one. You have seconds, not minutes.'
              : 'No Telegram until you turn it on. The engine still shadow-logs what it would have signalled.'}</p>
            <div className="binary-tier-legend" aria-label="Tier colour indicators">
              {tiers.map(t => <TierBadge key={t.id} tier={t.tier} tierName={t.name} indicator={t.indicator} confidencePercent={t.confidencePercent} />)}
            </div>
          </div>
          <button type="button" className="binary-power" aria-pressed={settings.enabled}
            disabled={saving} onClick={() => save({ enabled: !settings.enabled })}>
            {saving ? 'Saving…' : settings.enabled ? 'Turn OFF' : 'Turn ON'}
          </button>
        </div>
        {!settings.enabled && <p className="accounting-hint switch-warning">
          Read this before switching on: Tier 1 measured 57.6% on spot, and the tiers that add frequency measured 54.8% and 54.4% — both <strong>below the 55.6% break-even at an 80% payout</strong>. At that payout the extra signals lose slowly. They need roughly 85%+ payout, or the 2-minute expiry, to be worth taking.
        </p>}
        <div className="binary-switch-row">
          <div>
            <strong>Frequent tier (Tier 3)</strong>
            <p className="accounting-hint">
              {frequent ? `RSI 31–35 / 65–69, measured ${pct(frequent.measured.winRate)} over ${frequent.measured.n.toLocaleString('en-US')} trades — below break-even at 80% payout. It takes the total from about ${tiers[1]?.cappedCumulativePerDay} to ${frequent.cappedCumulativePerDay} signals a day.` : ''}
            </p>
          </div>
          <button type="button" className="binary-toggle" aria-pressed={settings.frequentTier}
            disabled={saving} onClick={() => save({ frequentTier: !settings.frequentTier })}>
            {settings.frequentTier ? 'Frequent: ON' : 'Frequent: OFF'}
          </button>
        </div>
        {saveError && <p role="alert" className="accounting-warning">{saveError}</p>}
      </section>
      <p className="status-line" role="status">{data.assets.some(a => a.signal)
        ? 'Signals fire only at 5-minute boundaries; the banner above counts down what’s live.'
        : `No trade right now. Signals fire only at 5-minute boundaries — the next one is ${wat(boundary)} WAT, in ${countdown(boundary - now)}.`}</p>

      <div className="binary-grid">
        {data.assets.map(asset => <article key={asset.pair}
          className={`binary-card ${asset.signal ? `${asset.signal.direction.toLowerCase()} tier-card-${asset.signal.tier}` : ''}`} style={asset.signal?.indicator ? { borderColor: asset.signal.indicator.border, boxShadow: `inset 0 6px 0 ${asset.signal.indicator.fill}` } : undefined}>
          <div className="binary-line">
            <strong>{asset.pair}</strong>
            {asset.signal
              ? <span className="binary-direction">{asset.signal.direction} {asset.signal.direction === 'CALL' ? '⬆' : '⬇'}</span>
              : <span className="binary-waiting">NO TRADE</span>}
          </div>
          {asset.signal && <p className="binary-signal-tier"><TierBadge tier={asset.signal.tier} tierName={asset.signal.tierName} indicator={asset.signal.indicator} confidencePercent={asset.signal.confidencePercent} /></p>}
          <p className="binary-regime">
            {asset.regime
              ? <><span className={`binary-regime-badge ${asset.regime.kind}`}>{regimeArrow(asset.regime)} {asset.regime.label}</span>
                  <span className="binary-waiting">direction {asset.regime.direction}</span></>
              : <span className="binary-waiting">Regime unknown — no clean closed candles</span>}
          </p>
          <p className="binary-price">{num(asset.price)}</p>
          <div className="rsi-block">
            <p className="rsi-line"><span>RSI</span><strong>{asset.rsi ?? '—'}</strong>
              <small>{asset.rsi == null ? '' : asset.rsi <= 25 || asset.rsi >= 75 ? 'Tier 1 territory'
                : asset.rsi <= 30 || asset.rsi >= 70 ? 'Tier 2 territory'
                : asset.rsi <= 35 || asset.rsi >= 65 ? 'Tier 3 territory' : 'not stretched'}</small></p>
            <RsiGauge rsi={asset.rsi}/>
            <p className="rsi-scale"><span>0</span><span>25</span><span>50</span><span>75</span><span>100</span></p>
          </div>
          {asset.signal?.confirmation && <p className={`binary-confirmation ${asset.signal.confirmation.state}`}>{asset.signal.confirmation.label}</p>}
          <details className="asset-details"><summary>Readings behind this</summary>
            <p>Volatility ratio {asset.volRatio ?? '—'}{asset.regime ? ` · efficiency ${asset.regime.er60} · EMA separation ${asset.regime.emaSeparation}` : ''}{asset.candleCloseAt ? ` · candle closed ${wat(asset.candleCloseAt)} WAT` : ''}</p>
            {asset.subminute && <div className="binary-subminute">
              <span className="binary-waiting">Sub-minute candles from real Coinbase trades, logged for A/B — they don’t gate signals.</span>
              <span>{subCandle(asset.subminute.s15, '15s')}</span>
              <span>{subCandle(asset.subminute.s30, '30s')}</span>
            </div>}
          </details>
          {asset.signal ? <>
            <p className="accounting-hint">
              <strong>{asset.signal.setupName}</strong>
              {asset.signal.shadow ? ' · shadow — nobody had the trader on for this tier, so it went nowhere' : ''}
              {asset.signal.belowBreakEven ? ' · this tier is below break-even at 80% payout' : ''}
            </p>
            <ul className="binary-reasons">{asset.signal.reasons.map(r => <li key={r}>{r}</li>)}</ul>
            <p className="accounting-hint">
              {asset.signal.entryAt ? `Entry ${wat(asset.signal.entryAt)} WAT · ` : ''}
              expiry {asset.signal.expiresAt
                ? `${wat(asset.signal.expiresAt)} WAT (${new Date(asset.signal.expiresAt) > now ? `${countdown(new Date(asset.signal.expiresAt) - now)} left` : 'expired, settlement lands on the next minute cycle'})`
                : '1 minute'}.
            </p>
          </> : asset.reason && !/mid-minute/i.test(asset.reason) ? <p className="accounting-hint">{plainCopy(asset.reason)}</p> : null}
        </article>)}
      </div>


      <AdaptationSection adaptation={data.adaptation} now={now}/>

      <DailySection daily={data.daily}/>

      <ForexSection forex={data.forex} now={now}/>

      <ChartSection chart={data.chart} now={now}/>

      <section aria-label="Fundamental analysis" className="binary-card binary-fundamentals">
        <div className="binary-line">
          <h2>Market context</h2>
          <span className="binary-waiting">{data.fundamentals ? `updated ${watShort(data.fundamentals.fetchedAt)} WAT` : 'first quiet minute fills this in'}</span>
        </div>
        {data.fundamentals ? <>
          <div className="binary-fng">
            {data.fundamentals.fearGreed ? <>
              <div>
                <span className={`binary-fng-value band-${data.fundamentals.fearGreed.band}`}>{data.fundamentals.fearGreed.value}</span>
                <strong> {data.fundamentals.fearGreed.label}</strong>
                <p className="accounting-hint">Crypto Fear &amp; Greed (alternative.me) · yesterday {data.fundamentals.fearGreed.yesterday ?? '—'} · 7-day average {data.fundamentals.fearGreed.avg7d} · 30-day {data.fundamentals.fearGreed.avg30d} · trend {data.fundamentals.fearGreed.trend}</p>
                <div className="binary-fng-gauge" role="img" aria-label={`Fear and Greed ${data.fundamentals.fearGreed.value} of 100, ${data.fundamentals.fearGreed.label}`}>
                  <span className="binary-fng-marker" style={{ left: `${data.fundamentals.fearGreed.value}%` }} />
                </div>
                <p className="binary-fng-scale"><span>0 extreme fear</span><span>50 neutral</span><span>100 extreme greed</span></p>
              </div>
            </> : <p className="accounting-hint">Fear &amp; Greed unavailable right now; the last good value returns on the next refresh.</p>}
            <div>
              <strong>Market: {data.fundamentals.market?.volatility.label}</strong>
              <p className="accounting-hint">News flow {data.fundamentals.market?.news.intensity}, {data.fundamentals.market?.news.sentiment} · {data.fundamentals.market?.news.headlinesLastHour} {data.fundamentals.market?.news.headlinesLastHour === 1 ? 'headline' : 'headlines'} in the last hour · {data.fundamentals.market?.news.highImpactLast2h} high-impact in the last 2 hours{data.fundamentals.market?.volatility.reasons.length ? ` · ${data.fundamentals.market.volatility.reasons.join(' · ')}` : ''}</p>
              <p className="accounting-hint">Per asset: {data.assets.map(a => a.fundamentals ? `${a.pair.split('/')[0]} ${a.fundamentals.volatility.state} (news ${a.fundamentals.news.intensity}, ${a.fundamentals.news.sentiment})` : `${a.pair.split('/')[0]} —`).join(' · ')}</p>
            </div>
          </div>
          {data.fundamentals.market?.news.highImpact.length > 0 && <p className="accounting-warning">⚠ High-impact right now: {data.fundamentals.market.news.highImpact.map(h => `${h.title} (${h.source}, ${watShort(h.publishedAt)} WAT)`).join(' · ')}</p>}
          <ul className="binary-news">
            {data.fundamentals.headlines.slice(0, 5).map((h, i) => <li key={i}>
              <span className={`binary-news-impact ${h.impact}`}>{h.impact}</span>
              <span>{h.link ? <a href={h.link} target="_blank" rel="noreferrer">{h.title}</a> : h.title}
                <small> {h.source} · {watShort(h.publishedAt)} WAT · {h.category} · {h.sentiment}{h.assets.length ? ` · ${h.assets.join(' ')}` : ''}{h.macro ? ' · macro' : ''}</small></span>
            </li>)}
          </ul>
          <details className="how-it-works"><summary>Why context doesn’t gate signals</summary>
            <p>{plainCopy(data.fundamentalsNote)} Sources: {data.fundamentals.sources?.map(x => `${x.name} ${x.ok ? '✓' : '✗'}`).join(' · ')} — free public feeds, refreshed on quiet minutes so news can never delay a boundary signal.</p>
            <div className="record-grid">
              <RecordTable title="By volatility (shadow)" entries={data.live?.byVolState}/>
              <RecordTable title="By Fear & Greed (shadow)" entries={data.live?.byFearGreed}/>
              <RecordTable title="By news flow (shadow)" entries={data.live?.byNewsIntensity}/>
            </div>
          </details>
        </> : <p className="accounting-hint">No fundamentals cache yet. Quiet minutes refresh Fear &amp; Greed and the news feeds; boundary cycles never fetch news, because a slow headline mustn't cost you the 15-second signal window.</p>}
      </section>

      <section aria-label="Signal tiers" className="binary-card">
        <div className="binary-line">
          <h2>The tiers, and what each one costs</h2>
          <span className="binary-waiting">break-even {data.breakEven}% at {Math.round(data.assumedPayout * 100)}% payout</span>
        </div>
        <p className="accounting-hint">Each row shows the signals that tier <em>adds</em>, because a blended rate would hide the decision you're actually making. Daily totals are after the two-per-window correlation cap, best tier first; signals cluster in volatile stretches, so quiet evenings and sudden bursts are both normal.</p>
        <div className="binary-tiers">
          {tiers.map(tier => <article key={tier.id} className={`binary-tier tier-card-${tier.tier}`} style={{ borderColor: tier.indicator?.border, boxShadow: `inset 0 6px 0 ${tier.indicator?.fill}` }}>
            <div className="binary-line">
              <TierBadge tier={tier.tier} tierName={tier.name} indicator={tier.indicator} confidencePercent={tier.confidencePercent} />
              <span className={tier.belowBreakEven ? 'binary-below' : 'binary-above'}>
                {tier.belowBreakEven ? 'below break-even' : 'above break-even'}
              </span>
            </div>
            <p className="binary-tier-rate">{pct(tier.measured.winRate)}<small>measured over {tier.measured.n.toLocaleString('en-US')} trades</small></p>
            <dl className="tier-facts">
              <div><dt>Fires when</dt><dd>{tier.rsiLabel}, with expanding volatility</dd></div>
              <div><dt>Adds</dt><dd>about {tier.addedPerDay} a day (~{tier.cappedCumulativePerDay} a day in total, after the cap)</dd></div>
              <div><dt>2-minute expiry</dt><dd>{pct(tier.twoMinuteWinRate)}</dd></div>
              <div><dt>Evidence</dt><dd>train {pct(tier.measured.train)} · holdout {pct(tier.measured.holdout)} · 95% interval {tier.measured.ci}</dd></div>
            </dl>
            <p className="accounting-hint"><strong>Live so far:</strong> {record(tier.live)}</p>
          </article>)}
        </div>
      </section>

      <section aria-label="Real record" className="binary-card">
        <div className="binary-line">
          <h2>Real record — 1-minute tiers, live</h2>
          <span className="binary-direction">{record(data.live?.overall)}</span>
        </div>
        <div className="record-grid">
          <RecordTable title="By asset" entries={data.live?.byAsset}/>
          <RecordTable title="By direction" entries={data.live?.byDirection}/>
          <RecordTable title="15s/30s confirmation (shadow A/B)" entries={data.live?.byConfirmation}/>
        </div>
        <details className="how-it-works"><summary>How this record is counted</summary>
          <p>{data.live?.note}</p>
          {data.live?.confirmationNote && <p>{plainCopy(data.live.confirmationNote)}</p>}
          {data.live?.previous5m?.n > 0 && <p>Previous 5-minute fade, kept separate so its stronger rule can’t flatter this record: {record(data.live.previous5m)}.</p>}
        </details>
        <div className="binary-line">
          <strong>Last 10 settled</strong>
          <span className="binary-waiting">display only — it doesn't steer the engine</span>
        </div>
        {data.last10?.sequence?.length > 0
          ? <p className="binary-sequence" aria-label="Last 10 results, oldest first">
              {(data.last10.entries || data.last10.sequence.map(result => ({ result }))).map((e, i) =>
                <span key={i} className={`binary-chip tier-chip ${e.result === 'W' ? 'won' : e.result === 'L' ? 'lost' : 'draw'}`} style={e.indicator ? { boxShadow: `0 0 0 2px ${e.indicator.border}` } : undefined} title={e.tier ? `${e.asset} ${e.direction} · Tier ${e.tier} ${e.tierName} · ${e.confidencePercent}% confidence` : e.result}>{e.result}{e.tier ? <small>{e.tier}</small> : null}</span>)}
            </p>
          : <p className="accounting-hint">Nothing settled under the 1-minute tiers yet. At a true 57%, ten trades will often show 30% or 90% by chance, so no gate tightens or relaxes on this panel.</p>}
      </section>

      <details className="how-it-works binary-evidence" aria-label="Backtest evidence">
        <summary>Why the tiers look like this</summary>
        <p>1-minute signals in three honest tiers, taken only at 5-minute candle boundaries — that’s where the backtest found the edge, and evaluating every minute dilutes it below break-even. Each asset shows its live regime, but the regime never decides the trade.</p>
        <ul className="binary-reasons">
          <li><strong>Trend pullbacks:</strong> {data.honesty?.trendPullback}</li>
          <li><strong>Range swings:</strong> {data.honesty?.rangeSwing}</li>
          <li><strong>The combination:</strong> {data.honesty?.combined}</li>
          <li><strong>Why boundaries only:</strong> {data.honesty?.boundary}</li>
          <li><strong>What these signals mostly are:</strong> {data.honesty?.trendExtension}</li>
          <li><strong>Frequency, honestly:</strong> {data.honesty?.frequency}</li>
          <li><strong>The OTC warning:</strong> {data.honesty?.otc}</li>
          <li><strong>Two minutes is better:</strong> {data.honesty?.twoMinute}</li>
          <li><strong>About the 80/20 target:</strong> {data.honesty?.target8020}</li>
          <li>{data.honesty?.oldEngine}</li>
        </ul>
        <p className="accounting-hint">
          The regime label is the backtest's combined classifier: trend needs a 60-minute efficiency ratio of at least 0.25 with EMA21 separated from EMA50 by 0.3·ATR60 in the same direction, swing/range needs efficiency at most 0.15 with the EMAs close together, and everything else is transitional. Forex runs separately above, in shadow, because its old Yahoo feed was degenerate and its evidence is thinner. {data.droppedAssets?.map(d => `${d.pair}: ${d.reason}`).join(' ')}
        </p>
      </details>

      <h2 className="history-heading">Signal history</h2>
      {data.history.length ? <ul className="binary-history">
        {data.history.map((h, i) => <li key={i}>
          <span className="hist-asset"><strong>{h.asset}</strong> {h.direction}</span>
          <span className="hist-tier">{h.tier
            ? <span className="tier-tag" style={h.indicator ? { boxShadow: `inset 4px 0 0 ${h.indicator.fill}` } : undefined}>T{h.tier} {h.tierName} · {h.confidencePercent}%</span>
            : h.setupLabel}{h.shadow ? <span className="binary-shadow">shadow</span> : ''}</span>
          <span className="hist-meta">RSI {h.rsi ?? '—'}{h.regime ? ` · ${h.regime}${h.regime_direction ? ` (${h.regime_direction})` : ''}` : ''}{h.confirmation ? ` · ${h.confirmation}` : ''}</span>
          <span className="hist-time">{watShort(h.window_start)} WAT{h.entry_delay_seconds != null ? ` (+${h.entry_delay_seconds}s)` : ''}</span>
          <span className={h.result ? `hist-result binary-result ${h.result}` : 'hist-result binary-waiting'}>
            {h.result === 'won' ? 'WIN' : h.result === 'lost' ? 'LOSE' : h.result ? 'DRAW' : `expires ${wat(h.expires_at)} WAT`}
          </span>
        </li>)}</ul>
        : <p className="accounting-hint">No signals yet. The engine only fires at a 5-minute boundary when RSI is genuinely stretched with expanding volatility, so some hours will be silent. Shadow signals land here too, labelled, whether or not anyone has the trader on.</p>}
      <p className="accounting-warning">{data.disclaimer}</p>
    </>}
  </section>;
}
