import { useCallback, useEffect, useRef, useState } from 'react';
import './binary-trader.css';

const wat = value => new Intl.DateTimeFormat('en-GB',
  { timeZone: 'Africa/Lagos', hour: '2-digit', minute: '2-digit', second: '2-digit',
    hour12: false }).format(new Date(value));
const watShort = value => new Intl.DateTimeFormat('en-GB',
  { timeZone: 'Africa/Lagos', day: '2-digit', month: 'short', hour: '2-digit',
    minute: '2-digit', hour12: false }).format(new Date(value));
const num = value => value == null ? '—'
  : Number(value).toLocaleString('en-US', { maximumFractionDigits: 6 });
const record = t => !t || !t.n ? 'nothing settled yet'
  : `${t.won}W-${t.lost}L${t.draws ? `-${t.draws}D` : ''} · ${t.winRate}% of ${t.n} decisive · ${t.units > 0 ? '+' : ''}${t.units} units at 80% payout`;
const countdown = ms => {
  const seconds = Math.max(0, Math.ceil(ms / 1000));
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
};
const subCandle = (c, label) => c
  ? `${label} ${c.direction === 'up' ? '🟢' : c.direction === 'down' ? '🔴' : '⚪'} ${c.direction} ${c.bodyBps > 0 ? '+' : ''}${c.bodyBps}bps · body ${Math.round(c.bodyShare * 100)}% of range · close ${Math.round(c.closePosition * 100)}% · ${c.trades} trades`
  : `${label} no trades`;
const tierStyle = indicator => indicator ? { background: indicator.fill, color: indicator.text, borderColor: indicator.border } : undefined;
const TierBadge = ({ tier, tierName, indicator, confidencePercent }) => tier ? <span className={`binary-tier-badge tier-${tier}`} style={tierStyle(indicator)} title={`${indicator?.colorName || ''} indicator`}>
  <span aria-hidden="true">{indicator?.emoji}</span> Tier {tier} {tierName}{confidencePercent != null ? ` · ${confidencePercent}% confidence` : ''}
</span> : null;
const regimeArrow = regime => regime?.direction === 'up' ? '↗'
  : regime?.direction === 'down' ? '↘' : '→';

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
        <p>1-minute signals in three honest tiers, taken only at 5-minute candle boundaries — that's where the backtest found the edge, and evaluating every minute dilutes it below break-even. Each asset shows its live regime, but the regime never decides the trade: trend pullbacks and range swings both measured as coin flips, so most signals here fade a trend that has pushed too far. The cycle runs every minute to settle trades and refresh regimes.</p>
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
      <section aria-label="Trader switch" className={`binary-switch ${settings.enabled ? 'is-on' : 'is-off'}`}>
        <div className="binary-switch-main">
          <div>
            <strong className="binary-switch-state">
              Trader is {settings.enabled ? 'ON' : 'OFF'}
            </strong>
            <p className="accounting-hint">{settings.enabled
              ? 'Tier 1 and Tier 2 signals go to your linked Telegram the moment a boundary produces one, plus Tier 3 while the Frequent tier below stays on. No trade is placed for you — you decide on each signal, and you have seconds, not minutes.'
              : 'Off is the default, and it means exactly this: no Telegram, ever, until you turn it on. The engine still shadow-logs what it would have signalled, because that forward record is the only way to learn whether Coinbase spot rates survive your platform\'s OTC quotes.'}</p>
            <p className="accounting-hint">
              Read this before switching on: Tier 1 measured 57.6% on spot, and the tiers that add frequency measured 54.8% and 54.4% — both <strong>below the 55.6% break-even at an 80% payout</strong>. At that payout the extra signals lose slowly. They need roughly 85%+ payout, or the 2-minute expiry, to be worth taking.
            </p>
            <div className="binary-tier-legend" aria-label="Tier colour indicators">
              {tiers.map(t => <TierBadge key={t.id} tier={t.tier} tierName={t.name} indicator={t.indicator} confidencePercent={t.confidencePercent} />)}
              <span className="accounting-hint">All tiers come in while the trader is on (Frequent can still be turned off below). Colour shows strength, the label and measured confidence say it in words.</span>
            </div>
          </div>
          <button type="button" className="binary-power" aria-pressed={settings.enabled}
            disabled={saving} onClick={() => save({ enabled: !settings.enabled })}>
            {saving ? 'Saving…' : settings.enabled ? 'Turn OFF' : 'Turn ON'}
          </button>
        </div>
        <div className="binary-switch-row">
          <div>
            <strong>Frequent tier (Tier 3)</strong>
            <p className="accounting-hint">
              {frequent ? `RSI 31–35 / 65–69. The signals it adds measured ${frequent.measured.winRate}% over ${frequent.measured.n.toLocaleString('en-US')} trades — below break-even at 80% payout — and take the total from about ${tiers[1]?.cappedCumulativePerDay} to ${frequent.cappedCumulativePerDay} signals a day after the two-per-window cap. It starts on because you asked for frequency; it only means anything once the trader itself is on.` : ''}
            </p>
          </div>
          <button type="button" className="binary-toggle" aria-pressed={settings.frequentTier}
            disabled={saving} onClick={() => save({ frequentTier: !settings.frequentTier })}>
            {settings.frequentTier ? 'Frequent: ON' : 'Frequent: OFF'}
          </button>
        </div>
        {saveError && <p role="alert" className="accounting-warning">{saveError}</p>}
      </section>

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
          <p className="accounting-hint">
            RSI {asset.rsi ?? '—'} · ATR14/ATR60 {asset.volRatio ?? '—'}
            {asset.regime ? ` · efficiency ${asset.regime.er60} · EMA21−50 ${asset.regime.emaSeparation}·ATR60` : ''}
            {asset.candleCloseAt ? ` · candle closed ${wat(asset.candleCloseAt)} WAT` : ''}
          </p>
          {asset.fundamentals && <p className="binary-fund-line">🌐 {asset.fundamentals.contextLine}</p>}
          {asset.subminute && <div className="binary-subminute">
            <span className="binary-waiting">1m RSI/regime above · sub-minute from real Coinbase trades</span>
            <span>{subCandle(asset.subminute.s15, '15s')}</span>
            <span>{subCandle(asset.subminute.s30, '30s')}</span>
            {asset.signal?.confirmation
              ? <span className={`binary-confirmation ${asset.signal.confirmation.state}`}>{asset.signal.confirmation.label} Logged for A/B; it doesn't gate the signal.</span>
              : <span className="binary-waiting">Confirmation is judged only when a signal fires at a boundary.</span>}
          </div>}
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
          </> : <p className="accounting-hint">{asset.reason}</p>}
        </article>)}
      </div>


      <section aria-label="Fundamental analysis" className="binary-card binary-fundamentals">
        <div className="binary-line">
          <strong>Fundamental analysis — Fear &amp; Greed, trade news, volatility</strong>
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
              <p className="accounting-hint">News flow {data.fundamentals.market?.news.intensity}, {data.fundamentals.market?.news.sentiment} · {data.fundamentals.market?.news.headlinesLastHour} headlines in the last hour · {data.fundamentals.market?.news.highImpactLast2h} high-impact in the last 2 hours{data.fundamentals.market?.volatility.reasons.length ? ` · ${data.fundamentals.market.volatility.reasons.join(' · ')}` : ''}</p>
              <p className="accounting-hint">Per asset: {data.assets.map(a => a.fundamentals ? `${a.pair.split('/')[0]} ${a.fundamentals.volatility.state} (news ${a.fundamentals.news.intensity}, ${a.fundamentals.news.sentiment})` : `${a.pair.split('/')[0]} —`).join(' · ')}</p>
            </div>
          </div>
          {data.fundamentals.market?.news.highImpact.length > 0 && <p className="accounting-warning">⚠ High-impact right now: {data.fundamentals.market.news.highImpact.map(h => `${h.title} (${h.source}, ${watShort(h.publishedAt)} WAT)`).join(' · ')}</p>}
          <ul className="binary-news">
            {data.fundamentals.headlines.slice(0, 12).map((h, i) => <li key={i}>
              <span className={`binary-news-impact ${h.impact}`}>{h.impact}</span>
              <span>{h.link ? <a href={h.link} target="_blank" rel="noreferrer">{h.title}</a> : h.title}
                <small> {h.source} · {watShort(h.publishedAt)} WAT · {h.category} · {h.sentiment}{h.assets.length ? ` · ${h.assets.join(' ')}` : ''}{h.macro ? ' · macro' : ''}</small></span>
            </li>)}
          </ul>
          <p className="accounting-hint">{data.fundamentalsNote} Sources: {data.fundamentals.sources?.map(x => `${x.name} ${x.ok ? '✓' : '✗'}`).join(' · ')} — free public feeds, refreshed on quiet minutes so news can never delay a boundary signal.</p>
          {data.live?.byVolState && <p className="accounting-hint">Shadow A/B so far — by volatility: {Object.entries(data.live.byVolState).filter(([,t]) => t.n).map(([a,t]) => `${a} ${record(t)}`).join(' · ') || 'nothing settled with fundamentals yet'} · by Fear &amp; Greed: {Object.entries(data.live.byFearGreed || {}).filter(([,t]) => t.n).map(([a,t]) => `${a} ${record(t)}`).join(' · ') || '—'} · by news: {Object.entries(data.live.byNewsIntensity || {}).filter(([,t]) => t.n).map(([a,t]) => `${a} ${record(t)}`).join(' · ') || '—'}</p>}
        </> : <p className="accounting-hint">No fundamentals cache yet. Quiet minutes refresh Fear &amp; Greed and the news feeds; boundary cycles never fetch news, because a slow headline mustn't cost you the 15-second signal window.</p>}
      </section>

      <section aria-label="Signal tiers" className="binary-card">
        <div className="binary-line">
          <strong>The tiers, and what each one costs</strong>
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
            <p className="binary-tier-rate">{tier.measured.winRate}% <small>measured · n={tier.measured.n.toLocaleString('en-US')} · confidence {tier.confidencePercent}%</small></p>
            <p className="accounting-hint">
              {tier.rsiLabel}, ATR14/ATR60 &gt; 1.2. Adds about {tier.addedPerDay}/day
              ({tier.cumulativePerDay}/day uncapped, ~{tier.cappedCumulativePerDay}/day capped).
              Train {tier.measured.train}% · holdout {tier.measured.holdout}% · 95% interval {tier.measured.ci}.
              At 2-minute expiry this tier measured {tier.twoMinuteWinRate}%.
            </p>
            <p className="accounting-hint"><strong>Live so far:</strong> {record(tier.live)}</p>
          </article>)}
        </div>
      </section>

      <section aria-label="Real record" className="binary-card">
        <div className="binary-line">
          <strong>Real record — 1-minute tiers, live</strong>
          <span className="binary-direction">{record(data.live?.overall)}</span>
        </div>
        <p className="accounting-hint">{data.live?.note}</p>
        {Object.keys(data.live?.byAsset || {}).length > 0 && <p className="accounting-hint">
          By asset: {Object.entries(data.live.byAsset).map(([a, t]) => `${a} ${record(t)}`).join(' · ')}
        </p>}
        {Object.keys(data.live?.byDirection || {}).length > 0 && <p className="accounting-hint">
          By direction: {Object.entries(data.live.byDirection).map(([a, t]) => `${a} ${record(t)}`).join(' · ')}
        </p>}
        {data.live?.byConfirmation && <p className="accounting-hint">
          15s/30s confirmation A/B: {Object.entries(data.live.byConfirmation).map(([a, t]) => `${a} ${record(t)}`).join(' · ')}. {data.live.confirmationNote}
        </p>}
        {data.live?.previous5m?.n > 0 && <p className="accounting-hint">
          Previous 5-minute fade, kept separate so its stronger rule can't flatter this record: {record(data.live.previous5m)}.
        </p>}
        <div className="binary-line">
          <strong>Last 10 settled</strong>
          <span className="binary-waiting">display only — it doesn't steer the engine</span>
        </div>
        {data.last10?.sequence?.length > 0
          ? <p className="binary-sequence" aria-label="Last 10 results, oldest first">
              {(data.last10.entries || data.last10.sequence.map(result => ({ result }))).map((e, i) =>
                <span key={i} className={`binary-chip tier-chip ${e.result === 'W' ? 'won' : e.result === 'L' ? 'lost' : 'draw'}`} style={tierStyle(e.indicator)} title={e.tier ? `${e.asset} ${e.direction} · Tier ${e.tier} ${e.tierName} · ${e.confidencePercent}% confidence` : e.result}>{e.result}{e.tier ? <small>{e.tier}</small> : null}</span>)}
            </p>
          : <p className="accounting-hint">Nothing settled under the 1-minute tiers yet. At a true 57%, ten trades will often show 30% or 90% by chance, so no gate tightens or relaxes on this panel.</p>}
      </section>

      <section aria-label="Backtest evidence" className="binary-card">
        <strong>Why there are no trend-pullback or range-swing signals</strong>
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
          The regime label is the backtest's combined classifier: trend needs a 60-minute efficiency ratio of at least 0.25 with EMA21 separated from EMA50 by 0.3·ATR60 in the same direction, swing/range needs efficiency at most 0.15 with the EMAs close together, and everything else is transitional. Forex stays out. {data.droppedAssets?.map(d => `${d.pair}: ${d.reason}`).join(' ')}
        </p>
      </section>

      <h2>Signal history</h2>
      {data.history.length ? <ul className="binary-history">
        {data.history.map((h, i) => <li key={i}>
          <span>
            <strong>{h.asset}</strong> {h.direction} <TierBadge tier={h.tier} tierName={h.tierName} indicator={h.indicator} confidencePercent={h.confidencePercent} />{h.tier ? '' : ` · ${h.setupLabel}`}
            {h.shadow ? <span className="binary-shadow">shadow</span> : ''}{h.confirmation ? <span className={`binary-confirmation ${h.confirmation}`}>{h.confirmation}</span> : ''}
            {h.regime ? ` · ${h.regime}${h.regime_direction ? ` (${h.regime_direction})` : ''}` : ''}
            {' '}· RSI {h.rsi ?? '—'} · entry {watShort(h.window_start)} WAT{h.entry_delay_seconds != null ? ` (+${h.entry_delay_seconds}s)` : ''}
          </span>
          <span className={h.result ? `binary-result ${h.result}` : 'binary-waiting'}>
            {h.result === 'won' ? 'WIN' : h.result === 'lost' ? 'LOSE' : h.result || `expires ${wat(h.expires_at)} WAT`}
          </span>
        </li>)}</ul>
        : <p className="accounting-hint">No signals yet. The engine only fires at a 5-minute boundary when RSI is genuinely stretched with expanding volatility, so some hours will be silent. Shadow signals land here too, labelled, whether or not anyone has the trader on.</p>}
      <p className="accounting-warning">{data.disclaimer}</p>
    </>}
  </section>;
}
