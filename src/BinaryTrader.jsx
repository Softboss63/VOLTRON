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

// Forex runs as its own shadow engine beside crypto: two pairs, Strong
// only, their own measured labels, and a promotion bar that advises rather
// than switches anything on. Every state — awaiting feed, market closed,
// rollover, live shadow — renders deliberately, because an empty-looking
// section reads as broken even when it's being honest.
const fxPrice = (value, digits) => value == null ? '—' : Number(value).toFixed(digits);
export function ForexSection({ forex, now = Date.now() }) {
  if (!forex) return null;
  const stateLabel = { 'awaiting-feed': 'Awaiting data feed', closed: 'Market closed',
    rollover: 'Daily rollover', active: 'Shadow — proving itself' }[forex.state] || forex.state;
  const p = forex.promotion;
  const progress = Math.min(100, p.settled / p.needed * 100);
  return <section aria-label="Forex shadow signals" className="binary-card forex-shadow">
    <div className="binary-line">
      <h2>Forex — shadow, proving itself</h2>
      <span className={`forex-state state-${forex.state}`}>{stateLabel}</span>
    </div>
    <p className="accounting-hint">
      Two pairs earned a trial and the rest didn't, so this isn't crypto's tiers on forex pairs.
      GBP/USD and USD/JPY run Strong only, with their own measured labels, and nothing here goes to Telegram
      until the forward record earns it.
    </p>
    <p className="forex-feed-note" role="status">{forex.feedNote}
      {forex.state === 'closed' && forex.reopensAt ? ` Trading reopens ${watShort(forex.reopensAt)} WAT.` : ''}
      {forex.state !== 'awaiting-feed' && forex.state !== 'closed' ? ` ${forex.sessionLabel} now.` : ''}
    </p>

    <div className="forex-grid">
      {forex.pairs.map(pair => <article key={pair.pair}
        className={`forex-pair ${pair.signal ? pair.signal.direction.toLowerCase() : ''}`}
        style={pair.signal?.indicator ? { borderColor: pair.signal.indicator.border, boxShadow: `inset 0 6px 0 ${pair.signal.indicator.fill}` } : undefined}>
        <div className="binary-line">
          <strong>{pair.pair}</strong>
          {pair.signal
            ? <span className="binary-direction">{pair.signal.direction} {pair.signal.direction === 'CALL' ? '⬆' : '⬇'} · shadow</span>
            : <span className="binary-waiting">{forex.state === 'closed' ? 'MARKET CLOSED' : forex.state === 'awaiting-feed' ? 'AWAITING FEED' : 'NO TRADE'}</span>}
        </div>
        <p className="binary-tier-rate">{pct(pair.measured.winRate)}<small>measured Strong · {pair.measured.n} backtested trades</small></p>
        <dl className="tier-facts">
          <div><dt>Evidence</dt><dd>train {pct(pair.measured.train)} · holdout {pct(pair.measured.holdout)} · about {pair.measured.perDay} signals a calendar day</dd></div>
          <div><dt>Forward record</dt><dd>{record(pair.record)}</dd></div>
          {pair.price != null && <div><dt>Last boundary</dt><dd>{fxPrice(pair.price, pair.digits)} · RSI {pair.rsi ?? '—'} · volatility ratio {pair.volRatio ?? '—'}{pair.candleCloseAt ? ` · candle closed ${wat(pair.candleCloseAt)} WAT` : ''}</dd></div>}
        </dl>
        {pair.signal
          ? <><ul className="binary-reasons">{pair.signal.reasons.map(r => <li key={r}>{r}</li>)}</ul>
              <p className="accounting-hint">Shadow signal — shown here, not sent to Telegram.
                {pair.signal.expiresAt ? ` Expires ${wat(pair.signal.expiresAt)} WAT; settlement lands with the next boundary's series.` : ''}</p></>
          : pair.reason && forex.state !== 'closed' && forex.state !== 'awaiting-feed'
            ? <p className="accounting-hint">{plainCopy(pair.reason)}</p> : null}
      </article>)}
    </div>

    <div className="forex-promotion">
      <div className="binary-line">
        <strong>Path to Telegram</strong>
        <span className="binary-waiting">{p.settled} of {p.needed} settled · break-even {p.breakEven}%</span>
      </div>
      <div className="forex-progress" role="progressbar" aria-valuenow={p.settled} aria-valuemin="0" aria-valuemax={p.needed}
        aria-label={`${p.settled} of ${p.needed} settled shadow signals`}>
        <span style={{ width: `${progress}%` }}/>
      </div>
      <p className="accounting-hint">
        {forex.record.n
          ? <>Forward record so far: <strong>{record(forex.record)}</strong>{forex.pending ? ` · ${forex.pending} pending settlement` : ''}. </>
          : 'No settled shadow signals yet. '}
        {p.eligible
          ? 'The bar is cleared — forex has earned a promotion decision, and that decision is yours. Nothing switched itself on.'
          : p.criteria}
      </p>
      <div className="record-grid">
        <RecordTable title="By session (shadow)" entries={Object.fromEntries(
          Object.entries(forex.bySession || {}).map(([k, v]) =>
            [{ asian: 'Asian', london: 'London', overlap: 'Overlap', 'new-york': 'New York' }[k] || k, v]))}/>
      </div>
      {forex.rolloverLog?.n > 0 && <p className="accounting-hint">Rollover log, kept separate: {record(forex.rolloverLog)}. {forex.rolloverLog.note}</p>}
    </div>

    <p className="accounting-warning">{forex.otcNote}</p>

    {forex.history?.length > 0 && <>
      <div className="binary-line"><strong>Recent shadow signals</strong>
        <span className="binary-waiting">settled on the exact expiry candle</span></div>
      <ul className="binary-history forex-history">
        {forex.history.slice(0, 10).map((h, i) => <li key={i}>
          <span className="hist-asset"><strong>{h.asset}</strong> {h.direction}</span>
          <span className="hist-tier"><span className="tier-tag">Strong · {h.measured_win_rate}% (n={h.measured_n})</span>
            <span className="binary-shadow">shadow</span>{h.rollover ? <span className="binary-shadow">rollover</span> : ''}</span>
          <span className="hist-meta">RSI {h.rsi ?? '—'} · {h.session}</span>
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
      <p className="accounting-hint">103 days of real 1-minute history, the exact shipped rule, no threshold tuning. Pooled forex Strong won 54.8% and fell to 52.6% in holdout, so the board as a whole doesn't clear break-even — two pairs do, thinly, and the interval still includes break-even. Shadow is how a thin edge proves it's real.</p>
    </details>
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


      <ForexSection forex={data.forex} now={now}/>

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
