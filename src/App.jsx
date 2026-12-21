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
import { dateTime, dateOnly, plainCopy } from './format.js';

const today = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Lagos' }).format(new Date());
const emptyBoard = { fixtures: [], errors: [] };
const emptyDaily = { predictions: {}, job: { state: 'idle' } };
const workspace = {
  live: 'Live games', upcoming: 'Upcoming fixtures', results: 'Results', accounting: 'Accounting', bookings: 'Bookings', binary: 'Binary Expert Trader',
};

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
  const shortLabel = { live: 'Live', upcoming: 'Upcoming', results: 'Results', accounting: 'Accounting', bookings: 'Bookings', binary: 'Trader' };
  const boardNotes = [...new Set(board.errors.map(plainCopy).filter(Boolean))];
  const hasCompetitionChoice = activeFeatured.length > 0 && (activeFeatured.length > 1 || otherCount > 0);
  const sourceNote = board.bridge
    ? 'Scores are coming from the free football-data.org feed while official SportyBet access is pursued. It covers 12 competitions, scores can lag, and it carries no odds.'
    : live ? 'SportyBet supplies live scores and clocks. Voltron uses ESPN team history and match stats when it can match them. Predictions are experimental.'
    : 'Fixtures come from SportyBet and keep its team names, so every match here can be checked against the bookmaker listing.';
  const resultGroups = rows.reduce((groups, f) => {
    const key = f.league || 'Other';
    (groups[key] ||= []).push(f); return groups;
  }, {});
  return <div className="app-shell">
    <aside className="sidebar">
      <div className="side-top">
        <div className="brand"><img className="brand-logo" src={voltronLogo} alt="" width="34" height="34"/>voltron</div>
        <div className="dashboard-auth-actions">{!authReady ? <span className="dashboard-user-email">Checking account…</span> : user ? <><span className="dashboard-user-email">{user.email}</span><button onClick={logout}>Log out</button></> : <><button onClick={() => { setAuthMode('login'); setAuthOpen(true); }}>Log in</button><button className="dashboard-signup" onClick={() => { setAuthMode('signup'); setAuthOpen(true); }}>Sign up</button></>}</div>
      </div>
      <nav className="workspace-tabs" aria-label="Workspace">
        {Object.entries(workspace).map(([key, label]) =>
          <button key={key} aria-current={page === key ? 'page' : undefined} onClick={() => selectPage(key)}>
            <span className="nav-full">{label}</span><span className="nav-short">{shortLabel[key]}</span>
          </button>)}
      </nav>
    </aside>
    <main className="main-content">
      {page === 'binary' ? user ? <Suspense fallback={<p>Loading…</p>}><BinaryTrader/></Suspense> : <section className="auth-required"><h1>Binary Expert Trader</h1><p>Log in or sign up to see Pocket Option and Binomo signals and get them in Telegram.</p><button className="primary-button" onClick={() => setAuthOpen(true)}>Log in or sign up</button></section> : page === 'accounting' ? user ? <Suspense fallback={<p>Loading…</p>}><Accounting accountId={user.id}/></Suspense> : <section className="auth-required"><h1>Your accounting, saved to your account</h1><p>Log in or sign up to set a bankroll goal, record tickets, and keep your history private across devices.</p><RefreshCountdown/><button className="primary-button" onClick={() => setAuthOpen(true)}>Log in or sign up</button></section> : page === 'bookings' ? user ? <Suspense fallback={<p>Loading…</p>}><Automation accountId={user.id} request={accountingRequest}/></Suspense> : <section className="auth-required"><h1>Bookings</h1><p>Four daily bet slips and a 5-to-1,000 odds ladder, built every morning under fixed rules — no straight home or away wins, combined odds of at least 3.00, pre-match and live never mixed. When the daily sync lands, each ticket carries a real SportyBet booking code you can copy in one tap. Log in to see today's tickets.</p><RefreshCountdown/><button className="primary-button" onClick={() => setAuthOpen(true)}>Log in or sign up</button></section> : <>
      <header className="match-header">
        <div>
          <h1>{workspace[page]}</h1>
          <p>{live ? 'Games in progress, and how they’re projected to finish.' : upcoming ? 'Scheduled games and their pre-match forecasts.' : 'Final scores, newest competitions first.'}</p>
        </div>
        <div className="match-header-status">
          <span role="status">{loading ? 'Updating…' : board.fetchedAt ? `Updated ${dateTime(board.fetchedAt)}` : 'Awaiting scores'}</span>
          <RefreshCountdown nextRefreshAt={board.nextRefreshAt}/>
          <button className="outline-button" onClick={() => refresh()}>Refresh</button>
        </div>
      </header>
      {(error || boardNotes.length > 0) && <p className="status-line" role="status">
        {error ? plainCopy(error) : boardNotes.join(' ')}
        {error && <button className="text-button" onClick={() => refresh()}>Retry</button>}
      </p>}
      <section className="toolbar">
        <nav className="sport-tabs" aria-label="Sport">{['soccer','basketball'].map(s => <button key={s} aria-pressed={sport === s} className={`sport-tab ${sport === s ? 'active' : ''}`} onClick={() => selectSport(s)}>{s === 'soccer' ? 'Soccer' : 'Basketball'}</button>)}</nav>
        <div className="toolbar-right">
          {upcoming && sport === 'soccer' && <button className={`sport-tab ${draws ? 'active' : ''}`} aria-pressed={draws} title="Show only the draw estimate on each card" onClick={() => setDraws(!draws)}>Draws only</button>}
          {!live && <input aria-label={upcoming ? 'Fixture date' : 'Results date'} type="date" value={date} onChange={e => setDate(e.target.value || today())}/>}
          <button className="outline-button" onClick={() => user ? setDrawer(true) : setAuthOpen(true)}>My picks ({picks.length})</button>
        </div>
      </section>
      {upcoming && (['running','queued'].includes(daily.job.state)
        ? <section className="analysis-progress" aria-label="Daily analysis progress">
            <div><strong>Analysing today's fixtures…</strong>
              <p>{daily.job.processed || 0} of {daily.job.total || board.fixtures.length} checked{daily.job.current ? ` · reading ${daily.job.current}` : ''}</p>
            </div>
            <progress aria-label="Fixtures analyzed" value={daily.job.processed || 0} max={daily.job.total || 1}/>
          </section>
        : <p className="status-line" role="status">
            {Object.keys(daily.predictions).length
              ? `Pre-match forecasts saved for ${Object.keys(daily.predictions).length} of ${board.fixtures.length} fixtures.`
              : 'No pre-match forecasts are saved for this date yet — the fixtures below are still good to browse, and Bookings has today’s tickets.'}
            {['partial','failed'].includes(daily.job.state) && <button className="text-button" onClick={retryAnalysis}>Retry the unavailable ones</button>}
          </p>)}
      {!live && (dailyError || daily.job.error) && <p className="status-line" role="alert">{plainCopy(dailyError || daily.job.error)}</p>}
      {page === 'results' && <nav className="status-filters" aria-label="Result status">
        {[['post', 'Finished'], ['waiting', 'Awaiting update']].map(([value, label]) =>
          <button key={value} className={resultStage === value ? 'active' : ''} aria-pressed={resultStage === value}
            onClick={() => { setResultStage(value); setCompetition('all'); }}>{label}</button>)}
      </nav>}
      {hasCompetitionChoice && <section className="competition-browser" aria-label="Competition filters">
        <div className="competition-list"><button className={competition === 'all' ? 'chosen' : ''} aria-pressed={competition === 'all'} onClick={() => setCompetition('all')}>All<span>{stageRows.length}</span></button>{activeFeatured.map(c =>
          <button key={c.name} className={competition === c.name ? 'chosen' : ''} aria-pressed={competition === c.name} onClick={() => setCompetition(c.name)}>{c.name}<span aria-label={`${c.count} fixtures`}>{c.count}</span></button>
        )}{otherCount > 0 && <button className={competition === 'other' ? 'chosen' : ''} aria-pressed={competition === 'other'} onClick={() => setCompetition('other')}>Other leagues<span>{otherCount}</span></button>}</div>
      </section>}
      <div className="section-heading"><h2>{competition === 'all' ? 'All competitions' : competition === 'featured' ? 'Featured competitions' : competition === 'other' ? 'Other leagues' : competition}</h2>
        <span>{rows.length} {live ? 'live ' : ''}{rows.length === 1 ? 'match' : 'matches'}{!live && ` · ${dateOnly(date)}`}</span></div>
      {!rows.length && !loading && !error && <div className="empty-state">
        <strong>{live ? 'Nothing in play right now.' : 'No matches for this selection and date.'}</strong>
        <p>{live ? 'Live games appear here as soon as a feed reports one. In the meantime, today’s tickets are already built.' : 'Try another date, or the other sport.'}</p>
        {live && <p className="empty-actions"><button className="outline-button" onClick={() => selectPage('bookings')}>See today’s slips</button><button className="outline-button" onClick={() => selectPage('upcoming')}>Upcoming fixtures</button></p>}
      </div>}
      {page === 'results' && rows.length > 0
        ? <div className="results-list">{Object.entries(resultGroups).map(([league, games]) =>
            <section key={league} className="results-group" aria-label={league}>
              <h3>{league}<span>{games.length}</span></h3>
              {games.map(f => <ResultRow key={f.id} fixture={f} prediction={daily.predictions[f.id]}/>)}
            </section>)}</div>
        : <div className={`fixture-grid ${live ? 'live-fixture-grid' : ''}`}>
            {rows.map(f => live
              ? <LiveFixture key={f.id} fixture={f} onAdd={save} saving={saving} selected={picks.find(p => p.fixtureId === f.id)}/>
              : <Fixture key={f.id} fixture={f} upcoming={upcoming} prediction={daily.predictions[f.id]} analysisError={daily.job.errors?.[f.id]} analysisRunning={['queued','running'].includes(daily.job.state)} draws={upcoming && draws} picks={picks} save={save}/>)}
          </div>}
      <details className="how-it-works"><summary>Data and sources</summary>
        <p>{sourceNote}</p>
        <p>The board checks for fresh scores every minute, and the underlying sync runs every 10 minutes — that's the countdown in the header. All dates and times are Africa/Lagos.</p>
      </details>
      <footer><a href="https://www.sportybet.com/ng/" target="_blank" rel="noreferrer">SportyBet live fixtures ↗</a><span>Times: Africa/Lagos</span></footer>
    </>}</main>
    <BetSlip open={drawer} picks={picks} api={api} onClose={() => setDrawer(false)} onRemove={save} saving={saving}/>
    {authOpen && <Auth key={authMode} initialMode={authMode} onAuthenticated={account => { setUser(account); setAuthOpen(false); setMessage('You’re signed in.'); }} onClose={() => setAuthOpen(false)}/>}
    {message && <div className="toast" role="status" onClick={() => setMessage('')}>{message} · Dismiss</div>}
  </div>;
}

function ResultRow({ fixture: f, prediction }) {
  const homeWon = f.homeScore != null && f.awayScore != null && f.homeScore > f.awayScore;
  const awayWon = f.homeScore != null && f.awayScore != null && f.awayScore > f.homeScore;
  const strongest = (prediction?.markets || []).slice().sort((a, b) => b.probability - a.probability)[0];
  return <div className="result-row">
    <span className="result-time">{dateTime(f.kickoff).replace(' WAT', '')}</span>
    <span className={`result-team home ${homeWon ? 'winner' : ''}`}>{f.home}</span>
    <span className="result-score">{f.homeScore ?? '–'} – {f.awayScore ?? '–'}</span>
    <span className={`result-team ${awayWon ? 'winner' : ''}`}>{f.away}</span>
    <span className="result-note">{strongest
      ? <span title="Strongest saved pre-match estimate">Forecast: {strongest.label} · {strongest.probability.toFixed(1)}%</span>
      : <span className="result-status">{f.status}</span>}</span>
  </div>;
}

function LiveFixture({ fixture, onAdd, selected, saving }) {
  return <article className="fixture-card is-live" aria-label={`${fixture.home} vs ${fixture.away}`}>
    <div className="fixture-meta"><span>{fixture.league}</span><span className="live-label">● Live</span></div>
    {fixture.bridge
      ? <><div className="score-row"><h3>{fixture.home}</h3><strong>{fixture.homeScore ?? '–'}</strong></div>
          <div className="score-row"><h3>{fixture.away}</h3><strong>{fixture.awayScore ?? '–'}</strong></div>
          <p className="live-clock">{fixture.status}</p></>
      : <InPlay fixture={fixture} onAddPick={onAdd} selected={selected} saving={saving}/>}
    <a className="match-link" href={fixture.sourceUrl} target="_blank" rel="noreferrer">{fixture.bridge ? 'Source: football-data.org ↗' : 'Open on SportyBet ↗'}</a>
  </article>;
}

function Fixture({ fixture: f, upcoming, prediction, analysisError, analysisRunning, draws, picks, save }) {
  const shown = (prediction?.markets || []).filter(m => !draws || m.category === 'draw').sort((a, b) => b.probability - a.probability);
  const strongest = shown.filter(m => m.probability >= 70).slice(0, 3);
  const renderMarket = m => <div className="prediction-row" key={m.id}><div><strong>{m.label}</strong><small>{m.probability.toFixed(1)}% model estimate · fair odds {m.fairOdds.toFixed(2)}</small></div>{upcoming && <button className="add-pick" onClick={() => save(m)}>{picks.some(p => p.id === m.id) ? 'Remove' : 'Add'}</button>}</div>;
  return <article className="fixture-card">
    <div className="fixture-meta"><span>{f.league}</span><span>{dateTime(f.kickoff)}</span></div>
    <div className="score-row"><h3>{f.home}</h3></div>
    <div className="score-row"><h3>{f.away}</h3></div>
    <div className="market">
      {!prediction && <p className="analysis-note">{analysisError ? plainCopy(analysisError) : analysisRunning ? 'Forecast being prepared.' : 'No saved forecast for this fixture.'}</p>}
      {prediction && <>
        {strongest.length > 0 ? strongest.map(renderMarket) : <><p className="analysis-note">{draws && shown.length ? 'The draw estimate is below 70%.' : prediction.reason || 'No market reaches 70% — the closest are below.'}</p>{shown.slice(0, 2).map(renderMarket)}</>}
        {prediction.expectedScores && <p className="expected-line">{f.sport === 'soccer' ? 'Expected goals' : 'Projected points'} <strong>{prediction.expectedScores.home.toFixed(1)} – {prediction.expectedScores.away.toFixed(1)}</strong>{prediction.lowHistory ? ' · low history, so treat this gently' : ''}</p>}
        {shown.length > 0 && <details><summary>All {draws ? 'draw ' : ''}estimates ({shown.length})</summary>{shown.map(renderMarket)}</details>}
        <details><summary>Why the model says this</summary><p>{prediction.source}</p><p>{prediction.method}</p><p>Completed games: {prediction.sample?.[0] || 0} home team / {prediction.sample?.[1] || 0} away team · saved {dateTime(prediction.generatedAt)}</p><ul>{prediction.factors?.map((factor,i) => <li key={i}>{typeof factor === 'string' ? factor : JSON.stringify(factor)}</li>)}</ul>{prediction.warnings?.map((w,i) => <p key={i}>{w}</p>)}<p>Uncalibrated estimates, not guarantees. Fair odds are not bookmaker prices.</p></details>
      </>}
    </div>
    <a className="match-link" href={f.sourceUrl} target="_blank" rel="noreferrer">{f.bridge ? 'Source: football-data.org ↗' : 'View on SportyBet ↗'}</a>
  </article>;
}
