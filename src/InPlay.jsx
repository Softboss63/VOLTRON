import { useEffect, useState } from 'react';
import { dateTime } from './format.js';

const statLabels = {
  possession: 'Possession %', shots: 'Shots attempted', shotsOnTarget: 'Shots on target', corners: 'Corners',
  yellowCards: 'Yellow cards', redCards: 'Red cards', fouls: 'Fouls', fieldGoals: 'Field goals made',
  freeThrows: 'Free throws made', freeThrowAttempts: 'Free throws attempted', rebounds: 'Rebounds',
  offensiveRebounds: 'Offensive rebounds', turnovers: 'Turnovers',
};

function LiveScore({ fixture }) {
  return <div className="live-score">
    <div className="score-row"><h3>{fixture.home}</h3><strong>{fixture.homeScore ?? '—'}</strong></div>
    <div className="score-row"><h3>{fixture.away}</h3><strong>{fixture.awayScore ?? '—'}</strong></div>
    <p className="live-clock">{fixture.status}</p>
  </div>;
}

function SoccerForecast({ prediction }) {
  const { scenarios, expectedRemaining } = prediction;
  if (!scenarios.length) return null;
  const [mostLikely, ...alternatives] = scenarios;
  return <>
    <div className="live-projection">
      <span>Most likely full-time score</span>
      <strong>{mostLikely.home} – {mostLikely.away}</strong>
      <small>{mostLikely.probability.toFixed(1)}% estimate · Home – away</small>
    </div>
    <p className="live-alternatives">Other likely scores {alternatives.map(sc =>
      <span key={`${sc.home}-${sc.away}`}>{sc.home}–{sc.away} <small>({sc.probability.toFixed(1)}%)</small></span>)}</p>
    <p className="model-note">Expected additional goals · {expectedRemaining.home.toFixed(2)} home / {expectedRemaining.away.toFixed(2)} away</p>
  </>;
}

function LiveEstimates({ fixtureId, children }) {
  const [open, setOpen] = useState(false);
  const [prices, setPrices] = useState(null);
  useEffect(() => {
    if (!open) return;
    const controller = new AbortController();
    let timer;
    async function refresh() {
      try {
        const response = await fetch('/api/live/' + encodeURIComponent(fixtureId) + '/odds', {
          signal: controller.signal, cache: 'no-store',
        });
        if (!response.ok) throw new Error('Odds unavailable');
        const result = await response.json();
        if (!controller.signal.aborted) setPrices(result.prices || {});
      } catch {
        if (!controller.signal.aborted) setPrices({});
      }
      if (!controller.signal.aborted) timer = setTimeout(refresh, 15000);
    }
    refresh();
    return () => { controller.abort(); clearTimeout(timer); };
  }, [open, fixtureId]);
  return <details className="live-estimates" onToggle={event => {
    setOpen(event.currentTarget.open);
    if (!event.currentTarget.open) setPrices(null);
  }}>
    <summary>More goal and total estimates</summary>
    <div className="estimate-heading"><strong>SportyBet decimal odds</strong><span>Updates every 15s</span></div>
    {children(prices)}
    <p className="model-note">One pick per match. Prices are rechecked at booking.</p>
  </details>;
}

export default function InPlay({ fixture, onStatusChange, onAddPick, selected, saving }) {
  const [data, setData] = useState(null), [error, setError] = useState(''), [now, setNow] = useState(Date.now());
  useEffect(() => {
    let cancelled = false;
    const controller = new AbortController();
    const poll = async () => {
      try {
        const response = await fetch(`/api/live/${encodeURIComponent(fixture.id)}`, { signal: controller.signal });
        const next = await response.json();
        if (!response.ok) throw new Error(next.error || 'Live analysis unavailable.');
        if (!cancelled && ['post', 'paused'].includes(next.snapshot.fixture.state)) {
          onStatusChange?.(fixture.id);
          setData(null); setError("This match is no longer live.");
          return;
        }
        if (!cancelled) { setData(next); setError(''); setNow(Date.now()); }
      } catch (e) { if (!cancelled) { setError(e.message); setData(null); } }

    };
    poll();
    const timer = fixture.observedAt ? null : setInterval(poll, 30000);
    const clock = setInterval(() => setNow(Date.now()), 5000);
    return () => { cancelled = true; clearInterval(timer); clearInterval(clock); controller.abort(); };
  }, [fixture.id, fixture.observedAt, onStatusChange]);
  if (error) return <><LiveScore fixture={fixture}/><section className="inplay-panel"><h4>In-play outlook unavailable</h4><p role="alert">{error}</p><small>Retrying automatically.</small></section></>;
  if (!data) return <><LiveScore fixture={fixture}/><section className="inplay-panel" aria-busy="true"><h4>Loading in-play forecast…</h4></section></>;
  const { snapshot: s, prediction: p } = data;
  const age = now - Date.parse(s.fetchedAt);
  const stale = !Number.isFinite(age) || age > 90000 || age < -5000;
  const fresh = !stale && p.state === 'ready' && s.fixture.state === 'in';
  const markets = p.markets.filter(m => !m.settled).sort((a, b) => b.probability - a.probability);
  const soccer = fixture.sport === 'soccer';
  const nextGoal = markets.find(m => m.id.endsWith(':next_goal'));
  const hasStats = Object.values(s.stats).some(side => Object.values(side).some(Number.isFinite));
  const scorers = s.events.filter(e => e.kind === 'goal');
  const events = s.events.filter(e => e.kind !== 'goal');
  const team = id => id === s.fixture.homeId ? s.fixture.home : id === s.fixture.awayId ? s.fixture.away : 'Team not supplied';
  const rows = fixture.sport === 'soccer' ? ['possession', 'shots', 'shotsOnTarget', 'corners', 'yellowCards', 'redCards', 'fouls']
    : ['shots', 'fieldGoals', 'freeThrows', 'rebounds', 'offensiveRebounds', 'turnovers', 'fouls'];
  const action = market => selected?.id === market.id ? 'Remove' : selected ? 'Replace pick' : 'Add to slip';
  const choose = market => onAddPick({ ...market, kind: 'live' });
  const showMarket = (m, prices) => {
    const price = prices?.[m.id];
    const available = data.bookingMarkets?.some(market => market.id === m.id);
    const saved = selected?.id === m.id;
    const label = available || saved ? action(m) : 'Unavailable';
    return <div className="prediction-row live-estimate" key={m.id}>
      <div><strong>{m.label}</strong><small>{m.probability.toFixed(1)}% model estimate</small></div>
      {Number.isFinite(price)
        ? <span className="live-estimate-price"><span>Odds</span>{price.toFixed(2)}</span>
        : <span className="estimate-missing">{prices === null ? 'Loading odds…' : 'Odds unavailable'}</span>}
      <button type="button" className="add-pick" aria-pressed={saved} aria-label={label + ': ' + m.label}
        disabled={saving || !onAddPick || (!available && !saved)} onClick={() => choose(m)}>{label}</button>
    </div>;
  };
  const liveOrder = { home_win: 0, draw: 1, away_win: 2 };
  const liveMarkets = (data.bookingMarkets || []).filter(m => /:live:(home_win|draw|away_win)$/.test(m.id))
    .sort((a, b) => liveOrder[a.id.split(':').at(-1)] - liveOrder[b.id.split(':').at(-1)]);
  const bookmakerOdds = fixture.bookmakerOutcomes?.odds || {};
  const priceKey = market => market.id.endsWith(':home_win') ? 'home' : market.id.endsWith(':away_win') ? 'away' : 'draw';
  return <><LiveScore fixture={!stale && s.fixture.state === 'in' ? s.fixture : fixture}/><section className="inplay-panel" aria-label="In-play analysis">
    <h4>{p.kind === 'bookmaker-fallback' ? 'Live market only' : 'Live prediction'}</h4>
    {!fresh && <p className="snapshot-stamp">Last update {dateTime(s.fetchedAt)}</p>}
    {!fresh && <p role="status">{stale ? 'This snapshot is too old to forecast from, so no forecast or odds are shown. Fresh data replaces it automatically.' : p.reason}</p>}
    {fresh && <>
      {p.clock && <div className="live-call">
        <span>≈ {p.clock.remaining.toFixed(1)} min left {soccer ? '· includes estimated stoppage time' : '· regulation'}</span>
        {soccer && nextGoal ? <strong>{nextGoal.probability >= 50 ? 'At least one more goal' : 'No more goals'} · {Math.max(nextGoal.probability, 100 - nextGoal.probability).toFixed(1)}%</strong>
          : <strong>Projected total · {Math.round(p.expectedFinal.home + p.expectedFinal.away)} points</strong>}
        <small>Score and clock · {p.baseline || 'Scoring baseline'} · {hasStats ? 'ESPN match stats' : 'No detailed live stats'}</small>
      </div>}
      {p.kind === 'bookmaker-fallback' ? <p role="status">No score prediction: a reliable regulation score and clock are required. Only bookmaker odds are available.</p> : fixture.sport === 'soccer' ? <SoccerForecast prediction={p}/>
        : <div className="live-projection"><span>Projected regulation score</span><strong>{Math.round(p.expectedFinal.home)} – {Math.round(p.expectedFinal.away)}</strong><small>Model’s central 80% total range: {p.totalRange.lower}–{p.totalRange.upper} points</small></div>}
      {p.clock && <LiveEstimates fixtureId={fixture.id}>
        {prices => markets.filter(m => m !== nextGoal && ['totals', 'goals'].includes(m.category)).map(m => showMarket(m, prices))}
      </LiveEstimates>}
    </>}
    {fixture.sport === 'soccer' && fresh && <section className="live-bet-market" aria-label="SportyBet live odds">
      <div className="live-bet-heading"><strong>Live 1X2 odds</strong><small>SportyBet · refresh before booking</small></div>
      {liveMarkets.length ? <div className="live-odds-grid">{liveMarkets.map(market => {
        const price = bookmakerOdds[priceKey(market)];
        return <button type="button" className="live-odd" key={market.id} disabled={saving || !fresh || !price || !onAddPick}
          onClick={() => choose(market)}>
          <span>{market.label}</span><strong>{price ? Number(price).toFixed(2) : '—'}</strong><small>{price ? action(market) : 'Unavailable'}</small>
        </button>;
      })}</div> : <p className="model-note">Current bookable 1X2 odds are unavailable for this match.</p>}
    </section>}
    <details className="live-evidence"><summary>Match stats and events</summary>
      <table className="live-stats"><caption>Missing values shown as —</caption><thead><tr><th scope="col">{s.fixture.home}</th><th scope="col">Statistic</th><th scope="col">{s.fixture.away}</th></tr></thead><tbody>{rows.map(key => <tr key={key}><td>{s.stats.home[key] ?? '—'}</td><th scope="row">{statLabels[key]}</th><td>{s.stats.away[key] ?? '—'}</td></tr>)}</tbody></table>
      {fixture.sport === 'soccer' && <><h5>Goal scorers</h5>{scorers.length ? <ul>{scorers.map(e => <li key={e.id}>{e.minute} {e.player || 'Scorer unavailable'} · {team(e.teamId)}{e.ownGoal ? ' (own goal)' : ''}</li>)}</ul> : <p>{s.fixture.homeScore === 0 && s.fixture.awayScore === 0 ? 'No goals so far.' : 'Scorer details unavailable.'}</p>}</>}
      {s.leaders.length > 0 && <><h5>Scoring leaders</h5><ul>{s.leaders.map((l,i) => <li key={i}>{l.player}: {l.points} points · {team(l.teamId)}</li>)}</ul></>}
      <h5>Injury reports</h5>{s.injuries.length ? <ul>{s.injuries.map((i, n) => <li key={n}>{[i.minute || i.reportedAt, i.player, i.status, i.detail, i.kind === 'team report' && 'Team availability report'].filter(Boolean).join(' · ')}</li>)}</ul> : <p>No injury reports in the feed.</p>}
      {events.length > 0 && <details><summary>Cards and substitutions</summary><ul>{events.map(e => <li key={e.id}>{e.minute} {e.kind.replaceAll('-', ' ')} · {e.player || 'Player unavailable'}{e.replaced ? ` replaces ${e.replaced}` : ''} · {team(e.teamId)}{e.injuryRelated && ' · Injury substitution'}</li>)}</ul></details>}
    </details>
    {p.clock && p.method && <details><summary>What shaped the forecast</summary><p>{p.method}</p><ul>{p.factors.map((factor,i) => <li key={i}>{factor}</li>)}</ul>{p.warnings.map((warning,i) => <p key={i}>{warning}</p>)}</details>}
    {data.storageError && <p role="alert">{data.storageError}</p>}
    {fresh && p.clock && <p className="model-note">Experimental estimates for regulation play. They update as match conditions change.</p>}
  </section></>;
}
