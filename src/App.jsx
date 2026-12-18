import { lazy, Suspense, useCallback, useEffect, useRef, useState } from 'react';
import voltronLogo from './assets/logo.svg';
import { featured, featuredCompetition } from './competitions.js';
import './competitions.css';
import './match-workspace.css';
import { request as accountingRequest } from './request.js';
const Accounting = lazy(() => import('./Accounting.jsx'));
import BetSlip from './BetSlip.jsx';
import InPlay from './InPlay.jsx';
const Automation = lazy(() => import('./Automation.jsx'));
const BinaryTrader = lazy(() => import('./BinaryTrader.jsx'));
import { matchStage } from './match-stage.js';
import Auth from './Auth.jsx';
import RefreshCountdown from './RefreshCountdown.jsx';
import './auth.css';

const today = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Lagos' }).format(new Date());
const emptyBoard = { fixtures: [], errors: [] };
const emptyDaily = { predictions: {}, job: { state: 'idle' } };
const workspace = {
  live: 'Live games', upcoming: 'Upcoming fixtures', results: 'Results', accounting: 'Accounting', bookings: 'Bookings', binary: 'Binary Expert Trader',
};
const matchTime = new Intl.DateTimeFormat('en-GB', { timeZone: 'Africa/Lagos', hour: '2-digit', minute: '2-digit' });

export default function App() {
  const [user, setUser] = useState(null), [authReady, setAuthReady] = useState(false), [authOpen, setAuthOpen] = useState(false), [authMode, setAuthMode] = useState('login');
  const [page, setPage] = useState(() => {
    try {
      const saved = localStorage.getItem('voltron-active-workspace');
      return Object.hasOwn(workspace, saved) ? saved : 'live';
    } catch { return 'live'; }
  });
  const [date, setDate] = useState(today), [sport, setSport] = useState('soccer');
  const [loadedBoard, setBoard] = useState(null), [picks, setPicks] = useState([]);
  const [error, setError] = useState(''), [loading, setLoading] = useState(false), [drawer, setDrawer] = useState(false);
  const [draws, setDraws] = useState(false), [message, setMessage] = useState('');
  const [loadedDaily, setDaily] = useState(null);
  const [dailyError, setDailyError] = useState(''), [resultStage, setResultStage] = useState('post');
  const [competition, setCompetition] = useState('all');
  useEffect(() => {
    try { localStorage.setItem('voltron-active-workspace', page); } catch { /* Storage can be disabled. */ }
  }, [page]);
  const api = useCallback(async (url, options = {}) => {
    const headers = { 'Content-Type': 'application/json', ...options.headers };
    const response = await fetch(url, { ...options, credentials: 'same-origin', headers });
    const data = await response.json();
    if (response.status === 401 && user) { setUser(null); setPicks([]); }
    if (!response.ok) throw new Error(data.error || data.errors?.join('; ') || 'Request failed');
    return data;
  }, [user]);
  useEffect(() => {
    let active = true;
    fetch('/api/auth/me', { credentials: 'same-origin' }).then(async response => {
      if (!response.ok) return null;
      return (await response.json()).user;
    }).then(account => { if (active) setUser(account); }).catch(() => {}).finally(() => { if (active) setAuthReady(true); });
    return () => { active = false; };
  }, []);
  const live = page === 'live', upcoming = page === 'upcoming';
  const analysisDate = upcoming || page === 'results' ? date : null;
  const stage = live ? 'in' : upcoming ? 'pre' : resultStage;
  const boardUrl = live ? '/api/fixtures/live' : analysisDate ? `/api/fixtures?date=${analysisDate}` : null;
  const board = loadedBoard?.url === boardUrl ? loadedBoard.data : emptyBoard;
  const daily = loadedDaily?.date === analysisDate ? loadedDaily.data : emptyDaily;
  const activeRequest = useRef(null);
  const refresh = useCallback(async (signal) => {
    if (!boardUrl) return;
    const request = {};
    activeRequest.current = request;
    setLoading(true);
    try {
      const data = await api(boardUrl, { signal });
      if (activeRequest.current === request) { setBoard({ url: boardUrl, data }); setError(''); }
    } catch (e) {
      if (activeRequest.current === request && !signal?.aborted) setError(e.message);
    } finally {
      if (activeRequest.current === request) setLoading(false);
    }
  }, [api, boardUrl]);
  useEffect(() => {
    if (!boardUrl) return;
    const controller = new AbortController();
    setError('');
    const poll = () => refresh(controller.signal);
    poll();
    const timer = setInterval(poll, 60000);
    return () => { activeRequest.current = null; controller.abort(); clearInterval(timer); };
  }, [boardUrl, refresh]);
  useEffect(() => {
    if (!user) { setPicks([]); return; }
    api('/api/picks').then(data => setPicks(data.picks)).catch(e => setMessage(e.message));
  }, [api, user]);
  useEffect(() => {
    let previousToday = today();
    const timer = setInterval(() => {
      const next = today();
      if (next !== previousToday) { const old = previousToday; previousToday = next; setDate(selected => selected === old ? next : selected); }
    }, 60000);
    return () => clearInterval(timer);
  }, []);
  useEffect(() => {
    if (!analysisDate) return;
    let timer;
    const controller = new AbortController();
    setDailyError('');
    const poll = async () => {
      try {
        const data = await api('/api/daily?date=' + analysisDate, { signal: controller.signal });
        if (!controller.signal.aborted) { setDaily({ date: analysisDate, data }); setDailyError(''); }
      } catch (e) {
        if (!controller.signal.aborted) setDailyError(e.message);
      }
      if (!controller.signal.aborted) timer = setTimeout(poll, 3000);
    };
    poll(); return () => { controller.abort(); clearTimeout(timer); };
  }, [analysisDate, api]);
  async function retryAnalysis() {
    try { await api('/api/daily?date=' + date, { method: 'POST' }); setDailyError(''); }
    catch (e) { setDailyError(e.message); }
  }

  const [saving, setSaving] = useState(false);
  async function save(pick) {
    if (saving) return;
    if (!user) { setAuthOpen(true); return; }
    setSaving(true);
    try {
      const exists = picks.some(p => p.id === pick.id);
      const data = await api(exists ? `/api/picks/${encodeURIComponent(pick.id)}` : '/api/picks?date=' + date, {
        method: exists ? 'DELETE' : 'POST', body: exists ? undefined : JSON.stringify({ id: pick.id }),
      });
      setPicks(data.picks);
      setMessage(exists ? 'Selection removed' : 'Slip saved');
      if (!exists && pick.kind === 'live') setDrawer(true);
    }
    catch (e) { setMessage(e.message); }
    finally { setSaving(false); }
  }
  async function copy() {
    try { await navigator.clipboard.writeText(picks.map(p => `${p.home} vs ${p.away} — ${p.label}`).join('\n')); setMessage('Selections copied. This is not a booking code.'); }
    catch { setMessage('Clipboard unavailable. Select and copy your picks manually.'); }
  }
  function selectPage(next) {
    if (next === page) return;
    setPage(next);
    setCompetition('all');
    setDrawer(false);
  }
  function selectSport(next) {
    if (['accounting', 'bookings', 'binary'].includes(page)) selectPage('live');
    setSport(next); setDraws(false); setDrawer(false); setCompetition('all');
  }
  async function logout() {
    try {
      const response = await fetch('/api/auth/logout', { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' } });
      if (!response.ok) throw new Error('Could not reach the account service. You are still signed in.');
      setUser(null); setPicks([]); setDrawer(false); setAuthOpen(false); setPage('live'); setMessage('You’re logged out.');
    } catch (error) { setMessage(error.message); }
  }
  const matchTimeNow = Date.now();
  const stageRows = board.fixtures.filter(f => f.sport === sport && matchStage(f, matchTimeNow) === stage);
  const activeFeatured = featured[sport].map(c => ({
    ...c,
    count: stageRows.filter(f => featuredCompetition(sport, f.league, f.leagueId, f.country)?.name === c.name).length,
  })).filter(c => c.count > 0);
  const otherCount = stageRows.filter(f => !featuredCompetition(sport, f.league, f.leagueId, f.country)).length;
  const rows = stageRows.filter(f => {
    const match = featuredCompetition(sport, f.league, f.leagueId, f.country);
    return competition === 'all' || (competition === 'featured' ? Boolean(match) : competition === 'other' ? !match : match?.name === competition);
  }).sort((a, b) => Date.parse(a.kickoff) - Date.parse(b.kickoff));
  useEffect(() => {
    if (competition !== 'all' && competition !== 'featured' && competition !== 'other'
      && !activeFeatured.some(c => c.name === competition)) setCompetition('all');
  }, [competition, sport, date, stageRows.length, activeFeatured.map(c => c.name).join('|')]);
  return <div className="app-shell">
    <aside className="sidebar"><div className="brand"><img className="brand-logo" src={voltronLogo} alt="" width="34" height="34"/>voltron</div><div className="side-label eyebrow">Match research</div><nav className="nav" aria-label="Sports navigation">{['soccer','basketball'].map(s => <button key={s} className={`nav-item ${['live','upcoming','results'].includes(page) && sport === s ? 'active' : ''}`} aria-pressed={['live','upcoming','results'].includes(page) && sport === s} onClick={() => selectSport(s)}>{s === 'soccer' ? 'Soccer' : 'Basketball'}</button>)}</nav><div className="side-label eyebrow">Trading</div><nav className="nav" aria-label="Trading navigation"><button className={`nav-item ${page === 'binary' ? 'active' : ''}`} aria-pressed={page === 'binary'} onClick={() => selectPage('binary')}>Binary Expert Trader</button></nav>{page !== 'binary' && <div className="sidebar-footer"><div className="live-card">Live feed: {board.bridge ? 'free bridge + saved SportyBet' : 'SportyBet'} · <RefreshCountdown nextRefreshAt={board.nextRefreshAt}/></div></div>}</aside>
    <main className="main-content">
      <nav className="workspace-tabs" aria-label="Workspace">
        {Object.entries(workspace).map(([key, label]) =>
          <button key={key} aria-current={page === key ? 'page' : undefined} onClick={() => selectPage(key)}>{label}</button>)}
      <div className="dashboard-auth-actions">{!authReady ? <span className="dashboard-user-email">Checking account…</span> : user ? <><span className="dashboard-user-email">{user.email}</span><button onClick={logout}>Log out</button></> : <><button onClick={() => { setAuthMode('login'); setAuthOpen(true); }}>Log in</button><button className="dashboard-signup" onClick={() => { setAuthMode('signup'); setAuthOpen(true); }}>Sign up</button></>}</div>
      </nav>
      {page === 'binary' ? user ? <Suspense fallback={<p>Loading…</p>}><BinaryTrader/></Suspense> : <section className="auth-required"><h1>Binary Expert Trader</h1><p>Log in or sign up to see Pocket Option and Binomo signals and get them in Telegram.</p><button className="primary-button" onClick={() => setAuthOpen(true)}>Log in or sign up</button></section> : page === 'accounting' ? user ? <Suspense fallback={<p>Loading…</p>}><Accounting accountId={user.id}/></Suspense> : <section className="auth-required"><h1>Your accounting, saved to your account</h1><p>Log in or sign up to set a bankroll goal, record tickets, and keep your history private across devices.</p><button className="primary-button" onClick={() => setAuthOpen(true)}>Log in or sign up</button></section> : page === 'bookings' ? user ? <Suspense fallback={<p>Loading…</p>}><Automation accountId={user.id} request={accountingRequest}/></Suspense> : <section className="auth-required"><h1>Automated bookings</h1><p>Log in or sign up to use automated booking generation.</p><button className="primary-button" onClick={() => setAuthOpen(true)}>Log in or sign up</button></section> : <>
      <header className={`match-header ${live ? 'match-header-live' : ''}`}>
        <div>
          <h1>{workspace[page]}</h1>
          <p>{live ? 'Follow games in progress and see how they’re projected to finish.' : upcoming ? 'Browse scheduled games and their pre-match forecasts.' : 'Browse final scores and fixtures awaiting a status update.'}</p>
        </div>
        <div className="match-header-status">
          <span role="status">{loading ? 'Updating…' : board.fetchedAt ? `Updated ${matchTime.format(new Date(board.fetchedAt))} WAT` : 'Awaiting scores'}</span>
          <RefreshCountdown nextRefreshAt={board.nextRefreshAt}/>
          <button className="outline-button" onClick={() => refresh()}>Refresh</button>
        </div>
      </header>
      <section className="toolbar">
        <nav className="sport-tabs" aria-label="Sport">{['soccer','basketball'].map(s => <button key={s} aria-pressed={sport === s} className={`sport-tab ${sport === s ? 'active' : ''}`} onClick={() => selectSport(s)}>{s === 'soccer' ? 'Soccer' : 'Basketball'}</button>)}</nav>
        {live && <div className="toolbar-right"><button className="outline-button" onClick={() => user ? setDrawer(true) : setAuthOpen(true)}>My picks ({picks.length})</button></div>}
        {!live && <div className="toolbar-right">
          {upcoming && sport === 'soccer' && <button className={`sport-tab ${draws ? 'active' : ''}`} aria-pressed={draws} onClick={() => setDraws(!draws)}>Draw category</button>}
          <input aria-label={upcoming ? 'Fixture date' : 'Results date'} type="date" value={date} onChange={e => setDate(e.target.value || today())}/>
          <button className="outline-button" onClick={() => user ? setDrawer(true) : setAuthOpen(true)}>My picks ({picks.length})</button>
        </div>}
      </section>
      {upcoming && <section className="analysis-progress" aria-label="Daily analysis progress">
        <div><strong>{['running', 'queued'].includes(daily.job.state) ? 'Analyzing daily fixtures…' : daily.job.state === 'complete' ? 'Daily analysis complete' : daily.job.state === 'partial' ? 'Analysis complete · some fixtures unavailable' : daily.job.state === 'failed' ? 'Analysis paused' : 'Preparing daily analysis…'}</strong>
          <p>{Object.keys(daily.predictions).length} analyses saved · {Object.values(daily.predictions).filter(p => p.state === 'ready').length} with estimates · {daily.job.processed || 0}/{daily.job.total || board.fixtures.length} fixtures checked</p>
          {daily.job.current && <small>Reading results: {daily.job.current}</small>}
          {daily.job.skipped > 0 && <small> · {daily.job.skipped} already started or unavailable for pre-match analysis</small>}
        </div>
        <progress aria-label="Fixtures analyzed" value={daily.job.processed || 0} max={daily.job.total || 1}/>
        {['partial', 'failed'].includes(daily.job.state) && <button className="outline-button" onClick={retryAnalysis}>Retry unavailable analyses</button>}
      </section>}
      {!live && (dailyError || daily.job.error) && <p role="alert">{dailyError || daily.job.error}</p>}
      {page === 'results' && <nav className="status-filters" aria-label="Result status">
        {[['post', 'Finished'], ['waiting', 'Awaiting update']].map(([value, label]) =>
          <button key={value} className={resultStage === value ? 'active' : ''} aria-pressed={resultStage === value}
            onClick={() => { setResultStage(value); setCompetition('all'); }}>{label}</button>)}
      </nav>}
      {error && <p role="alert">{error} <button className="outline-button" onClick={() => refresh()}>Retry</button></p>}
      {board.errors.map(e => <p role="alert" key={e}>{e}</p>)}
      <section className="competition-browser" aria-label="Competition filters">
        <div className="competition-heading"><h2>Competitions</h2>{otherCount > 0 && <button className={`outline-button ${competition === 'other' ? 'chosen' : ''}`} aria-pressed={competition === 'other'} onClick={() => setCompetition('other')}>Other leagues ({otherCount})</button>}</div>
        <div className="competition-list"><button className={competition === 'all' ? 'chosen' : ''} aria-pressed={competition === 'all'} onClick={() => setCompetition('all')}>All competitions<span>{stageRows.length}</span></button>{activeFeatured.length > 0 && <button className={competition === 'featured' ? 'chosen' : ''} aria-pressed={competition === 'featured'} onClick={() => setCompetition('featured')}>All featured<span>{activeFeatured.reduce((sum, c) => sum + c.count, 0)}</span></button>}{activeFeatured.map(c =>
          <button key={c.name} className={competition === c.name ? 'chosen' : ''} aria-pressed={competition === c.name} onClick={() => setCompetition(c.name)}>{c.name}<span aria-label={`${c.count} fixtures`}>{c.count}</span></button>
        )}</div>
        <p className="coverage-note">{live
          ? board.bridge ? 'Bridge source: football-data.org free feed, 12 competitions, delayed scores and no odds, while official SportyBet access is pursued.' : 'SportyBet supplies live scores and clocks. Voltron uses ESPN team history and match stats when matched. Predictions are experimental.'
          : board.bridge ? 'Bridge source: football-data.org free feed, 12 competitions, delayed scores and no odds, while official SportyBet access is pursued.' : 'Upcoming fixtures are sourced from SportyBet and use its listed team names, so every displayed match can be checked against its bookmaker fixture.'}</p>
      </section>
      <div className="section-heading"><h2>{competition === 'all' ? 'All competitions' : competition === 'featured' ? 'Featured competitions' : competition === 'other' ? 'Other leagues' : competition}</h2>
        <span>{rows.length} {live ? 'live ' : ''}{rows.length === 1 ? 'match' : 'matches'}{!live && ` · ${date}`}</span></div>
      {!rows.length && !loading && !error && <div className="empty-state">
        {live ? 'No games in progress for this selection.' : 'No matches for this selection and date.'}
        {live && <p><button className="outline-button" onClick={() => selectPage('upcoming')}>View upcoming fixtures</button></p>}
      </div>}
      <div className={`fixture-grid ${live ? 'live-fixture-grid' : ''}`}>
        {rows.map(f => live
          ? <LiveFixture key={f.id} fixture={f} onAdd={save} saving={saving} selected={picks.find(p => p.fixtureId === f.id)}/>
          : <Fixture key={f.id} fixture={f} upcoming={upcoming} prediction={daily.predictions[f.id]} analysisError={daily.job.errors?.[f.id]} analysisRunning={['queued','running','idle'].includes(daily.job.state)} draws={upcoming && draws} picks={picks} save={save}/>)}
      </div>
      <footer><a href="https://www.sportybet.com/ng/" target="_blank" rel="noreferrer">SportyBet live fixtures ↗</a><span>Scores refresh every 30 seconds · Dates and times: Africa/Lagos</span></footer>
    </>}</main>
    <BetSlip open={drawer} picks={picks} api={api} onClose={() => setDrawer(false)} onRemove={save} saving={saving}/>
    {authOpen && <Auth key={authMode} initialMode={authMode} onAuthenticated={account => { setUser(account); setAuthOpen(false); setMessage('You’re signed in.'); }} onClose={() => setAuthOpen(false)}/>}
    {message && <div className="toast" role="status" onClick={() => setMessage('')}>{message} · Dismiss</div>}
  </div>;
}
function LiveFixture({ fixture, onAdd, selected, saving }) {
  return <article className="fixture-card is-live" aria-label={`${fixture.home} vs ${fixture.away}`}>
    <div className="fixture-meta"><span>{fixture.league}</span><span className="live-label">● Live</span></div>
    {fixture.bridge
      ? <><div className="score-row"><h3>{fixture.home}</h3><strong>{fixture.homeScore ?? '–'}</strong></div>
          <div className="score-row"><h3>{fixture.away}</h3><strong>{fixture.awayScore ?? '–'}</strong></div>
          <p className="analysis-note">{fixture.status}</p></>
      : <InPlay fixture={fixture} onAddPick={onAdd} selected={selected} saving={saving}/>}
    <a className="match-link" href={fixture.sourceUrl} target="_blank" rel="noreferrer">{fixture.bridge ? 'Source: football-data.org ↗' : 'Open on SportyBet ↗'}</a>
  </article>;
}

function Fixture({ fixture: f, upcoming, prediction, analysisError, analysisRunning, draws, picks, save }) {
  const shown = (prediction?.markets || []).filter(m => !draws || m.category === 'draw').sort((a, b) => b.probability - a.probability);
  const strongest = shown.filter(m => m.probability >= 70).slice(0, 3);
  const renderMarket = m => <div className="prediction-row" key={m.id}><div><strong>{m.label}</strong><small>{m.probability.toFixed(1)}% model estimate · Fair odds {m.fairOdds.toFixed(2)}</small></div>{upcoming && <button className="add-pick" onClick={() => save(m)}>{picks.some(p => p.id === m.id) ? 'Remove' : 'Add'}</button>}</div>;
  return <article className="fixture-card">
    <div className="fixture-meta"><span>{f.league}</span><span>{upcoming ? 'Scheduled' : f.status}</span></div>
    <div className="score-row"><h3>{f.home}</h3>{!upcoming && <strong>{f.homeScore ?? '–'}</strong>}</div>
    <div className="score-row"><h3>{f.away}</h3>{!upcoming && <strong>{f.awayScore ?? '–'}</strong>}</div>
    <p className="kickoff">{new Date(f.kickoff).toLocaleString('en-GB', { timeZone: 'Africa/Lagos', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })} WAT</p>
    <div className="market">
      <h4>{upcoming ? 'Pre-match prediction' : 'Saved pre-match prediction'}</h4>
      {!prediction && <p className="analysis-note">{analysisError || (!upcoming ? 'No pre-match forecast was saved.' : analysisRunning ? 'Queued for pre-match analysis.' : 'Pre-match analysis unavailable.')}</p>}
      {prediction && <>
        <div className="saved-label">✓ Saved pre-match · {new Date(prediction.generatedAt).toLocaleTimeString('en-GB', { timeZone: 'Africa/Lagos' })} WAT</div>
        {prediction.lowHistory && <p className="analysis-note"><strong>Low history · Low-confidence baseline</strong></p>}
        {prediction.expectedScores && <div className="live-projection">
          <span>{f.sport === 'soccer' ? 'Expected goals · Home – away' : 'Projected points · Home – away'}</span>
          <strong>{prediction.expectedScores.home.toFixed(1)} – {prediction.expectedScores.away.toFixed(1)}</strong>
          <small>Model averages, not an exact-score guarantee</small>
        </div>}
        {strongest.length > 0 ? <><p className="market-label">Highest model estimates · 70% or above</p>{strongest.map(renderMarket)}</> : <><p>{draws && shown.length ? 'The draw estimate is below 70%.' : prediction.reason || 'No market reaches the 70% threshold.'}</p>{shown.slice(0, 2).map(renderMarket)}</>}
        {shown.length > 0 && <details><summary>All {draws ? 'draw ' : ''}estimates ({shown.length})</summary>{shown.map(renderMarket)}</details>}
        <details><summary>Analysis and evidence</summary><p>{prediction.source}</p><p>{prediction.method}</p><p>Completed games: {prediction.sample?.[0] || 0} home team / {prediction.sample?.[1] || 0} away team</p><ul>{prediction.factors?.map((factor,i) => <li key={i}>{typeof factor === 'string' ? factor : JSON.stringify(factor)}</li>)}</ul>{prediction.warnings?.map((w,i) => <p key={i}>{w}</p>)}</details>
        <small className="model-note">Uncalibrated estimates, not guarantees. Fair odds are not bookmaker prices.</small>
      </>}
    </div>
    <a className="match-link" href={f.sourceUrl} target="_blank" rel="noreferrer">{f.bridge ? 'Source: football-data.org ↗' : 'View on SportyBet ↗'}</a>
  </article>;
}
