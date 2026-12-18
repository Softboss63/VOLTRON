import { useCallback, useEffect, useState } from 'react';
import './binary-trader.css';

const wat = value => new Intl.DateTimeFormat('en-GB',
  { timeZone: 'Africa/Lagos', hour: '2-digit', minute: '2-digit' }).format(new Date(value));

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
    const timer = setInterval(load, 30000);
    return () => clearInterval(timer);
  }, [load]);

  return <section className="binary-trader">
    <header className="match-header">
      <div>
        <h1>Binary Expert Trader</h1>
        <p>Crypto and forex 5-minute CALL / PUT signals for Pocket Option and Binomo, computed from live spot prices. Only signals at {data?.minConfidence ?? 75}% confidence or higher are shown — anything weaker is NO TRADE, here and in the Voltron Telegram bot.</p>
      </div>
      <div className="match-header-status">
        <span role="status">{data ? `Updated ${wat(data.generatedAt)} WAT` : 'Loading signals…'}</span>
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
              ? <span className="binary-direction">{asset.signal.direction} {asset.signal.direction === 'CALL' ? '⬆' : '⬇'} · {asset.signal.confidence}%</span>
              : <span className="binary-waiting">NO TRADE · waiting</span>}
          </div>
          <p className="binary-price">{asset.price == null ? '—' : asset.price.toLocaleString('en-US', { maximumFractionDigits: 6 })}</p>
          <p className="accounting-hint">
            Trend {asset.trend || '—'} · RSI {asset.rsi ?? '—'} · Stochastic {asset.stochastic ?? '—'} · 5-min momentum {asset.momentum == null ? '—' : `${asset.momentum > 0 ? '+' : ''}${asset.momentum}%`}
          </p>
          {asset.score && <p className="accounting-hint">
            Bullish {asset.score.bullish} vs bearish {asset.score.bearish}
            {asset.pattern ? ` · ${asset.pattern}` : ''}
            {asset.support ? ` · support ${asset.support.toLocaleString('en-US', { maximumFractionDigits: 6 })}` : ''}
            {asset.resistance ? ` · resistance ${asset.resistance.toLocaleString('en-US', { maximumFractionDigits: 6 })}` : ''}
          </p>}
          {asset.signal ? <>
            <ul className="binary-reasons">{asset.signal.reasons.map(r => <li key={r}>{r}</li>)}</ul>
            {asset.signal.against?.length > 0 && <p className="accounting-hint">Against it: {asset.signal.against.join('; ')}.</p>}
            <p className="accounting-hint">Expiry {data.expiryMinutes} minutes{asset.signal.expiresAt ? ` · until ${wat(asset.signal.expiresAt)} WAT` : ''}. Open the pair on Pocket Option or Binomo and decide for yourself.</p>
          </> : <p className="accounting-hint">{asset.reason}</p>}
        </article>)}
      </div>

      <h2>Last 10 trades</h2>
      {data.last10?.trades ? <>
        <p className="binary-sequence" aria-label={`Last ${data.last10.trades} results, oldest first`}>
          {data.last10.sequence.map((r, i) =>
            <span key={i} className={`binary-chip ${r === 'W' ? 'won' : r === 'L' ? 'lost' : 'draw'}`}>{r}</span>)}
        </p>
        <p className="accounting-hint">
          {data.last10.won} won · {data.last10.lost} lost{data.last10.draws ? ` · ${data.last10.draws} draw` : ''}
          {' '}· <strong>{data.last10.winRate}% win rate</strong> · {data.last10.grade}
          {' '}· {data.last10.units > 0 ? '+' : ''}{data.last10.units} units at an 80% payout, flat stake
          {data.last10.streak ? ` · current streak ${data.last10.streak > 0 ? `${data.last10.streak} wins` : `${-data.last10.streak} losses`}` : ''}
        </p>
        <p className="accounting-hint">
          {Object.entries(data.last10.byDirection).map(([d, v]) => `${d}: ${v.won}W-${v.lost}L`).join(' · ')}
          {' — '}
          {Object.entries(data.last10.byAsset).map(([a, v]) => `${a}: ${v.won}W-${v.lost}L`).join(' · ')}
        </p>
        {data.last50?.trades > 10 && <p className="accounting-hint">
          Last {data.last50.trades}: {data.last50.winRate}% win rate, {data.last50.units > 0 ? '+' : ''}{data.last50.units} units.
        </p>}
      </> : <p className="accounting-hint">No settled trades yet. Every signal is tracked to expiry and scored here — win rate, streak, CALL vs PUT, and per-pair record over the last 10.</p>}

      <h2>Signal history</h2>
      <p className="accounting-hint">
        Settled record: {data.record.won} won · {data.record.lost} lost
        {data.record.settled ? ` (${Math.round(data.record.won / data.record.settled * 100)}% of ${data.record.settled})` : ' — no settled signals yet'}.
        Results are checked against the spot price at expiry.
      </p>
      {data.history.length ? <ul className="binary-history">
        {data.history.map((h, i) => <li key={i}>
          <span><strong>{h.asset}</strong> {h.direction} · {h.confidence}% · {wat(h.created_at)} WAT</span>
          <span className={h.result ? `binary-result ${h.result}` : 'binary-waiting'}>
            {h.result || `expires ${wat(h.expires_at)}`}
          </span>
        </li>)}
      </ul> : <p className="accounting-hint">No signals yet. One fires only at {data.minConfidence ?? 75}% confidence or higher — then it lands here and in Telegram. Older entries below that floor are history, not actionable signals.</p>}
      <p className="accounting-warning">{data.disclaimer}</p>
    </>}
  </section>;
}
