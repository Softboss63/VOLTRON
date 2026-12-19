import { useCallback, useEffect, useState } from 'react';
import './binary-trader.css';

const wat = value => new Intl.DateTimeFormat('en-GB',
  { timeZone: 'Africa/Lagos', hour: '2-digit', minute: '2-digit' }).format(new Date(value));
const num = value => value == null ? '—'
  : Number(value).toLocaleString('en-US', { maximumFractionDigits: 6 });
const record = t => !t || !t.n ? 'no settled trades yet'
  : `${t.won}W-${t.lost}L${t.draws ? `-${t.draws}D` : ''} · ${t.winRate}% of ${t.n} decisive · ${t.units > 0 ? '+' : ''}${t.units} units at 80% payout`;

export default function BinaryTrader() {
  const [data, setData] = useState(null);
  const [error, setError] = useState('');

  const load = useCallback(async () => {
    try {
      const response = await fetch('/api/binary/signals', { credentials: 'same-origin' });
      const body = await response.json();
      if (!response.ok) throw new Error(body.error || 'Signals unavailable');
      setData(body); setError('');
    } catch (e) { setError(e.message); }
  }, []);

  useEffect(() => {
    load();
    const timer = setInterval(load, 20000);
    return () => clearInterval(timer);
  }, [load]);

  const setup = data?.setup;
  return <section className="binary-trader">
    <header className="match-header">
      <div>
        <h1>Binary Expert Trader</h1>
        <p>One backtested setup, <strong>Fade extremes</strong>: when 1-minute RSI(14) closes at or below 25 it signals CALL, at or above 75 it signals PUT, only while volatility is expanding (ATR14/ATR60 &gt; 1.2), only at 5-minute candle boundaries, and at most the two most extreme assets per window. The probability shown is the measured rate — <strong>59%</strong> — not a confidence score. Break-even at an 80% payout is 55.6%.</p>
      </div>
      <div className="match-header-status">
        <span role="status">{data
          ? `Next boundary ${wat(data.nextBoundaryAt)} WAT${data.lastCycle?.boundaryAt ? ` · last cycle ${wat(data.lastCycle.boundaryAt)}` : ''}`
          : 'Loading signals…'}</span>
        <button className="outline-button" onClick={load}>Refresh</button>
      </div>
    </header>
    {error && <p role="alert">{error}</p>}
    {data && <>
      <div className="binary-grid">
        {data.assets.map(asset => <article key={asset.pair}
          className={`binary-card ${asset.signal ? asset.signal.direction.toLowerCase() : ''}`}>
          <div className="binary-line">
            <strong>{asset.pair}</strong> <span className="binary-waiting">{asset.kind}</span>
            {asset.signal
              ? <span className="binary-direction">{asset.signal.direction} {asset.signal.direction === 'CALL' ? '⬆' : '⬇'} · {Math.round(asset.signal.probability * 100)}%</span>
              : <span className="binary-waiting">NO TRADE · waiting</span>}
          </div>
          <p className="binary-price">{num(asset.price)}</p>
          <p className="accounting-hint">
            RSI {asset.rsi ?? '—'} · ATR14/ATR60 {asset.volRatio ?? '—'}
            {asset.candleCloseAt ? ` · candle closed ${wat(asset.candleCloseAt)} WAT` : ''}
          </p>
          {asset.signal ? <>
            <p className="accounting-hint"><strong>{asset.signal.setupName}</strong> — calibrated probability {Math.round(asset.signal.probability * 100)}%, the rate this setup actually won in 120 days of backtest.</p>
            <ul className="binary-reasons">{asset.signal.reasons.map(r => <li key={r}>{r}</li>)}</ul>
            <p className="accounting-hint">
              {asset.signal.entryAt ? `Entry ${wat(asset.signal.entryAt)} WAT · ` : ''}
              expiry {asset.signal.expiresAt ? `${wat(asset.signal.expiresAt)} WAT` : '5 minutes'}.
              Acting a full minute late cost about five points in the backtest, so a stale signal isn't the same trade.
            </p>
          </> : <p className="accounting-hint">{asset.reason}</p>}
        </article>)}
      </div>

      <section aria-label="Real record" className="binary-card">
        <div className="binary-line">
          <strong>Real record — live</strong>
          <span className="binary-direction">{record(data.live?.overall)}</span>
        </div>
        <p className="accounting-hint">{data.live?.note}</p>
        {Object.keys(data.live?.byAsset || {}).length > 0 && <p className="accounting-hint">
          By asset: {Object.entries(data.live.byAsset).map(([a, t]) => `${a} ${record(t)}`).join(' · ')}
        </p>}
        {Object.keys(data.live?.byDirection || {}).length > 0 && <p className="accounting-hint">
          By direction: {Object.entries(data.live.byDirection).map(([a, t]) => `${a} ${record(t)}`).join(' · ')}
        </p>}
        <div className="binary-line">
          <strong>Last 10 settled</strong>
          <span className="binary-waiting">display only — it doesn't steer the engine</span>
        </div>
        {data.last10?.sequence?.length > 0
          ? <p className="binary-sequence" aria-label="Last 10 results, oldest first">
              {data.last10.sequence.map((r, i) =>
                <span key={i} className={`binary-chip ${r === 'W' ? 'won' : r === 'L' ? 'lost' : 'draw'}`}>{r}</span>)}
            </p>
          : <p className="accounting-hint">Nothing settled under the new engine yet. At a true 59%, ten trades will often show 30% or 90% by chance, so no gate tightens or relaxes on this panel any more.</p>}
      </section>

      <section aria-label="Backtest evidence" className="binary-card">
        <strong>What the backtest actually found</strong>
        <ul className="binary-reasons">
          <li>This setup, capped at two per window: <strong>59.6%</strong> (994W-675L, 15 draws) over 120 days of Coinbase spot, about 14 signals a day. Uncapped it won 59.2% in a 60-day holdout nobody had seen when the rule was chosen, and 59.3% in the main 60 days.</li>
          <li>The old engine won <strong>46.1%</strong> over 8,464 signals in the same replay. It fired after the move was over — median RSI 68 in the trade direction — and its 85–90% “confidence” band won 47.7%, which is why confidence is gone.</li>
          <li><strong>About the 80/20 target:</strong> {data.honesty?.target8020}</li>
          <li><strong>About OTC:</strong> {data.honesty?.otc}</li>
          <li>Expectancy, not a confidence floor, decides whether this setup may signal: 59% measured against 55.6% break-even at an 80% payout is +{setup?.expectancyPerUnit} units per unit staked on spot, before any OTC haircut.</li>
        </ul>
        <p className="accounting-hint">
          Forex is out for now. {data.droppedAssets?.map(d => `${d.pair}: ${d.reason}`).join(' ')}
        </p>
      </section>

      <h2>Signal history (new engine)</h2>
      {data.history.length ? <ul className="binary-history">
        {data.history.map((h, i) => <li key={i}>
          <span><strong>{h.asset}</strong> {h.direction} · RSI {h.rsi ?? '—'} · {Math.round(Number(h.calibrated_probability || 0.59) * 100)}% · entry {wat(h.window_start)} WAT{h.entry_delay_seconds != null ? ` (+${h.entry_delay_seconds}s)` : ''}</span>
          <span className={h.result ? `binary-result ${h.result}` : 'binary-waiting'}>
            {h.result === 'won' ? 'WIN' : h.result === 'lost' ? 'LOSE' : h.result || `expires ${wat(h.expires_at)} WAT`}
          </span>
        </li>)}</ul>
        : <p className="accounting-hint">No signals yet under the new engine. It only fires at a 5-minute boundary when RSI is genuinely extreme with expanding volatility — some hours will be silent, and that's the setup working as tested. Qualifying signals land here and in Telegram.</p>}
      <p className="accounting-warning">{data.disclaimer}</p>
    </>}
  </section>;
}
