import { Fragment, useEffect, useRef, useState } from 'react';
import RefreshCountdown from './RefreshCountdown.jsx';
import './bookings.css';
import { money, dateTime as fmtDateTime, plainCopy } from './format.js';

const dateTime = fmtDateTime;

const kickoffTime = value => new Date(value).toLocaleString('en-GB', {
  timeZone: 'Africa/Lagos', day: 'numeric', month: 'short',
  hour: '2-digit', minute: '2-digit',
}) + ' WAT';

const resultBadge = r => ({ won: 'Won', lost: 'Lost' }[r] || null);
const BOOKINGS_PAGE_SIZE = 5;
const naira = money;

function TicketPanel({ code, request, accountId }) {
  const [ticket, setTicket] = useState(null);
  const [err, setErr] = useState('');
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let active = true;
    async function load() {
      setLoading(true); setErr('');
      try {
        const data = await request(accountId, '/automation/ticket/' + encodeURIComponent(code));
        if (active) { setTicket(data); setLoading(false); }
      } catch (e) {
        if (active) { setErr(e.message); setLoading(false); }
      }
    }
    load();
    const timer = setInterval(load, 30000);
    return () => { active = false; clearInterval(timer); };
  }, [code, accountId, request]);

  if (loading && !ticket) return <p className="accounting-hint">Loading ticket…</p>;
  if (err) return <p className="accounting-warning">{err}</p>;
  if (!ticket) return null;

  const statusLabel = s => ({ won: 'Won', lost: 'Lost', void: 'Void', pending: 'Pending' }[s] || s);

  return (
    <div className="ticket-panel">
      {ticket.legs.map((leg, i) => (
        <div key={i} className="ticket-leg">
          <div className="ticket-leg-header">
            <strong>{leg.home} vs {leg.away}</strong>
            <span className="ticket-leg-status">{statusLabel(leg.status)}</span>
          </div>
          <div className="ticket-leg-meta">
            <span>{leg.league}</span>
            <span>{kickoffTime(leg.kickoff)}</span>
          </div>
          <div className="ticket-leg-pick">
            <span>{leg.market}: <strong>{leg.selection}</strong></span>
            {Number.isFinite(leg.odds) && <span>@ {leg.odds.toFixed(2)}</span>}
          </div>
          {leg.eventScore && <div className="ticket-leg-score">Score: {leg.eventScore}</div>}
          {leg.checkNote && <small className="accounting-hint">{leg.checkNote}</small>}
        </div>
      ))}
      {ticket.combinedOdds && (
        <p className="ticket-combined">Combined odds: <strong>{ticket.combinedOdds.toFixed(2)}</strong></p>
      )}
      <p className="accounting-hint" style={{ marginTop: '0.5rem' }}>
        Updates every 30 seconds. Final settlement is by SportyBet.
      </p>
    </div>
  );
}

export default function Automation({ accountId, request }) {
  const [state, setState] = useState(null);
  const [busy, setBusy] = useState(false);
  const [actionBusy, setActionBusy] = useState(null); // code being actioned
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');
  const [openTicket, setOpenTicket] = useState(null);
  const sequence = useRef(0);
  const path = '/automation';

  useEffect(() => {
    if (busy) return;
    const controller = new AbortController();
    async function poll() {
      const id = ++sequence.current;
      try {
        const data = await request(accountId, path, { signal: controller.signal });
        if (controller.signal.aborted || id !== sequence.current) return;
        setState(data); setError('');
      } catch (e) {
        if (!controller.signal.aborted && id === sequence.current)
          setError('Could not refresh automation. ' + e.message);
      }
    }
    poll();
    const timer = setInterval(poll, 15000);
    return () => { clearInterval(timer); controller.abort(); };
  }, [accountId, busy, request]);

  async function update(body) {
    sequence.current++;
    setBusy(true); setNotice(''); setError('');
    try {
      const data = await request(accountId, path, { method: 'PUT', body });
      setState(data);
    } catch (e) { setNotice('Change not confirmed. ' + e.message); }
    finally { setBusy(false); }
  }

  async function confirmStake(code) {
    setActionBusy(code); setNotice(''); setError('');
    try {
      const data = await request(accountId, `/automation/stake-attempts/${encodeURIComponent(code)}/confirm`, { method: 'POST', body: {} });
      setState(data);
      setNotice('Stake approved. Place it in SportyBet with the booking code.');
    } catch (e) { setNotice(e.message); }
    finally { setActionBusy(null); }
  }

  async function remove(code) {
    if (!confirm('Remove this booking? This cannot be undone.')) return;
    setActionBusy(code); setNotice(''); setError('');
    try {
      const data = await request(accountId, `/automation/${encodeURIComponent(code)}`, { method: 'DELETE' });
      setState(data); setNotice('Booking removed.');
      if (openTicket === code) setOpenTicket(null);
    } catch (e) { setNotice(e.message); }
    finally { setActionBusy(null); }
  }

  const scansOff = state?.sportyBetAutomation?.enabled === false;
  return <section className="auto-mode" aria-labelledby="auto-mode-title">
    <header className="match-header">
      <div>
        <h1 id="auto-mode-title">Bookings</h1>
        <p>Today’s slips and the odds ladder, built once a day under your rules. You place every bet yourself.</p>
      </div>
      <div className="match-header-status">
        {state && (scansOff
          ? <span className="status-chip">Codes daily · scans off</span>
          : <button type="button" className="outline-button" role="switch" aria-label="Automated bookings"
              aria-checked={state.enabled} disabled={busy}
              onClick={() => update({ enabled: !state.enabled })}>{state.enabled ? 'On' : 'Off'}</button>)}
        <RefreshCountdown nextRefreshAt={state?.nextRefreshAt}/>
      </div>
    </header>
    {error && <p className="status-line" role="alert">{plainCopy(error)}</p>}
    {state && <>
      <BridgeSelections/>

      {state.sportyBetAutomation?.enabled !== false && <AutoStakingPanel autoStaking={state.autoStaking} busy={busy}
        onMode={stakeMode => update({ stakeMode })}
        onKillSwitch={killSwitch => update({ killSwitch })}
        onConfirm={confirmStake}/>}

      <TelegramConnect accountId={accountId} linked={state.telegramLinked} botUsername={state.telegramBotUsername} linkPayload={state.telegramLinkPayload} request={request} onUpdate={setState}/>

      {notice && <p role="status">{notice}</p>}

      <BookingHistory bookings={state.bookings} openTicket={openTicket} setOpenTicket={setOpenTicket}
        accountId={accountId} request={request} actionBusy={actionBusy} onRemove={remove}/>
      <details className="how-it-works"><summary>How booking codes work</summary>
        {scansOff
          ? <p>Booking codes are on; bet placement isn’t automated. Once a day Voltron matches its stored fixtures against SportyBet, builds the slips and ladder from games SportyBet actually offers, and gets a real code for each one. Paste a code into SportyBet, review the ticket, and place any bet yourself. The old boards, booking scans and staking stay off, and the code sync has its own switch.</p>
          : <p>Voltron syncs with SportyBet every 10 minutes and builds multi-game tickets at minimum 3.00 combined odds, with pre-match and live games always on separate tickets.</p>}
        <p>The rules don’t bend: no straight home or away win selections, one leg per game, at least 3.00 combined, pre-match and live never mixed, and tickets settle automatically. Codes only ever come from SportyBet’s own response and get verified before they’re shown — Voltron never invents one.</p>
        {state.checkedAt && !scansOff && <p>Last scan {dateTime(state.checkedAt)} · {state.status}</p>}
      </details>
    </>}
  </section>;
}

function TelegramConnect({ accountId, linked, botUsername, linkPayload, request, onUpdate }) {
  const deepLink = botUsername && linkPayload ? `https://t.me/${botUsername}?start=${linkPayload}` : null;
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');

  async function disconnect() {
    setBusy(true); setNotice('');
    try {
      const data = await request(accountId, '/automation/telegram', { method: 'PUT', body: { chatId: null } });
      onUpdate(data); setNotice('Telegram disconnected.');
    } catch (e) { setNotice(e.message); }
    finally { setBusy(false); }
  }

  return <div className="telegram-connect">
    <strong>Voltron on Telegram</strong>
    {linked
      ? <><span className="tg-linked">Connected</span>
          <button className="outline-button" disabled={busy} onClick={disconnect}>Disconnect</button></>
      : <><span className="tg-unlinked">Not connected</span>
          {deepLink && <a className="outline-button" href={deepLink} target="_blank" rel="noreferrer">
            Connect Telegram ↗
          </a>}</>}
    <p className="accounting-hint">
      {linked
        ? 'New codes, results and the kill switch, straight to Telegram.'
        : deepLink
          ? <>Tap Connect Telegram, then <b>Start</b> in the Voltron bot — it links this account by itself.</>
          : 'The Voltron bot isn\'t set up on the server yet.'}
    </p>
    {notice && <p role="status">{notice}</p>}
  </div>;
}

function AutoStakingPanel({ autoStaking, busy, onMode, onKillSwitch, onConfirm }) {
  if (!autoStaking) return null;
  const { mode, killSwitch, autoKillSwitch, autoKillUntil, consecutiveLosses = 0, placementEnabled, attempts = [], accounting } = autoStaking;
  const modes = [
    ['off', 'Off'], ['booking', 'Booking only'], ['dry-run', 'Dry-run'], ['confirm', 'Confirm each stake'],
  ];
  return <div className="auto-staking">
    <div className="auto-line">
      <strong>Automated staking (per your Accounting page)</strong>
      <button type="button" className="outline-button kill-switch" disabled={busy}
        aria-pressed={killSwitch} onClick={() => onKillSwitch(!killSwitch)}>
        {killSwitch ? 'Kill switch ON — tap to release' : 'Kill switch'}
      </button>
    </div>
    {autoKillSwitch && <p className="accounting-warning" role="status">
      Kill switch is on automatically after 3 losses in a row. Voltron is paused and resumes
      by itself {autoKillUntil ? 'at ' + new Intl.DateTimeFormat('en-GB', { timeZone: 'Africa/Lagos', dateStyle: 'medium', timeStyle: 'short' }).format(new Date(autoKillUntil)) + ' WAT' : 'tomorrow'}.
    </p>}
    {!autoKillSwitch && consecutiveLosses > 0 && <p className="accounting-hint">
      {consecutiveLosses} settled loss{consecutiveLosses === 1 ? '' : 'es'} in a row — the kill switch
      trips automatically at 3 and Voltron resumes the next day.
    </p>}
    <div className="auto-staking-modes" role="group" aria-label="Staking mode">
      {modes.map(([value, label]) => (
        <button key={value} type="button" className="outline-button" disabled={busy || killSwitch}
          aria-pressed={mode === value} onClick={() => onMode(value)}>{label}</button>
      ))}
    </div>
    {accounting ? <p className="accounting-hint">
      Balance {naira(accounting.balance)} · next stake {naira(accounting.nextStake)} ·
      max stake {accounting.maxStake ? naira(accounting.maxStake) : 'not set'} ·
      monthly budget {accounting.monthlyStakeBudget ? naira(accounting.monthlyStakeUsed) + ' of ' + naira(accounting.monthlyStakeBudget) + ' used' : 'not set'} ·
      monthly loss limit {accounting.monthlyLossLimit ? naira(accounting.monthlyLossLimit) : 'not set'}.
      Limits: max 2 tickets/day, 4-hour cooldown, stake capped at 1% of balance, daily exposure 2% of opening balance,
      kill switch trips automatically after 3 losses in a row and Voltron resumes the next day, combined odds at least 3.00.
    </p> : <p className="accounting-hint">Set your opening balance, target, monthly budget and loss limit on the Accounting page to enable automated staking.</p>}
    {!placementEnabled && <p className="accounting-hint">
      SportyBet's terms prohibit automated betting, so Voltron sizes and checks every stake automatically
      (dry-run or confirm mode) and you place the approved stake in SportyBet yourself. No bet is placed for you.
    </p>}
    {attempts.length > 0 && <ul className="auto-staking-attempts">
      {attempts.slice(0, 5).map(attempt => (
        <li key={attempt.code}>
          <code className="code-chip">{attempt.code}</code>
          <span>{attempt.mode} · {attempt.state.replaceAll('_', ' ')} · {naira(attempt.stake)}
            {attempt.combined_odds ? ' @ ' + Number(attempt.combined_odds).toFixed(2) : ''}</span>
          {attempt.state === 'awaiting_confirmation' && <>
            <button type="button" className="outline-button" disabled={busy || autoKillSwitch || killSwitch}
              onClick={() => onConfirm(attempt.code)}>Approve stake</button>
            <a className="outline-button" target="_blank" rel="noreferrer"
              href={'https://www.sportybet.com/ng/?shareCode=' + attempt.code}>Open in SportyBet ↗</a>
          </>}
          {attempt.state === 'blocked' && Array.isArray(attempt.checks) &&
            <small>{attempt.checks.filter(c => !c.pass).map(c => c.detail).join(' ')}</small>}
        </li>
      ))}
    </ul>}
  </div>;
}

export function BookingHistory({ bookings, openTicket, setOpenTicket, accountId, request, actionBusy, onRemove }) {
  const [page, setPage] = useState(0);
  if (!Array.isArray(bookings)) return <p className="accounting-warning" role="status">History is temporarily unavailable.</p>;
  if (!bookings.length) return <p className="accounting-hint">Verified codes will appear here. Tickets settle automatically from SportyBet results.</p>;
  const sorted = [...bookings].sort((a, b) =>
    (Date.parse(b?.created_at) || 0) - (Date.parse(a?.created_at) || 0));
  const totalPages = Math.max(1, Math.ceil(sorted.length / BOOKINGS_PAGE_SIZE));
  const safePage = Math.min(page, totalPages - 1);
  const start = safePage * BOOKINGS_PAGE_SIZE;
  const recent = sorted.slice(start, start + BOOKINGS_PAGE_SIZE);
  return <>
    <h3>Booking history</h3>
    <div className="accounting-table-scroll auto-history-scroll" role="region" aria-label="Booking history" tabIndex={0}>
      <table className="accounting-table auto-history-table responsive-table">
        <caption>Showing {start + 1}–{start + recent.length} of {sorted.length} {sorted.length === 1 ? 'booking' : 'bookings'} · newest first</caption>
        <thead><tr>
          <th scope="col">Booked</th><th scope="col">Ticket</th><th scope="col" className="num">Combined</th>
          <th scope="col" className="num">Suggested stake</th><th scope="col">Code</th><th scope="col">Result</th><th scope="col">Actions</th>
        </tr></thead>
        <tbody>{recent.map((record, index) => {
          const selections = Array.isArray(record?.selections) ? record.selections
            : record?.selection && typeof record.selection === 'object' ? [record.selection] : [];
          if (!selections.length || !selections.every(s => s && Number.isFinite(s.probability))) {
            return <tr key={record?.code || index}><td colSpan={7}>
              <p className="accounting-hint" role="status">Saved record details are unavailable.</p>
            </td></tr>;
          }
          const b = { ...record, selections };
          const isBusy = actionBusy === b.code;
          const isOpen = openTicket === b.code;
          const badge = resultBadge(b.result);
          const expired = Date.parse(b.expires_at) <= Date.now();
          return <Fragment key={b.code}>
            <tr className={b.result ? 'row-settled' : ''}>
              <td data-label="Booked">{dateTime(b.created_at)}</td>
              <td data-label="Ticket" className="auto-history-games">
                <strong>{b.selections[0].home} vs {b.selections[0].away}</strong>
                <small>{b.selections.length} {b.selections.length === 1 ? 'game' : 'games'} · {b.kind === 'live' ? 'Live' : 'Pre-match'}</small>
              </td>
              <td data-label="Combined" className="num">{b.selections.every(x => Number.isFinite(x.odds) && x.odds > 1)
                ? b.selections.reduce((acc, x) => acc * x.odds, 1).toFixed(2) : '—'}</td>
              <td data-label="Suggested stake" className="num">{naira(b.stake)}</td>
              <td data-label="Code"><code className="code-chip">{b.code}</code></td>
              <td data-label="Result">
                {badge
                  ? <span className={`ticket-status status-${b.result}`}>{badge}</span>
                  : <><span className="ticket-status status-pending">Pending</span>
                      {expired && <small className="auto-expired"> settles automatically</small>}</>}
              </td>
              <td data-label="Actions">
                <div className="auto-history-actions">
                  <button className="outline-button" aria-expanded={isOpen}
                    onClick={() => setOpenTicket(isOpen ? null : b.code)}>
                    {isOpen ? 'Hide' : 'View ticket'}
                  </button>
                  <a href={'https://www.sportybet.com/ng/?shareCode=' + b.code}
                    target="_blank" rel="noreferrer" className="text-button">SportyBet ↗</a>
                  <button className="text-button remove-btn" disabled={isBusy}
                    onClick={() => onRemove(b.code)}>Remove</button>
                </div>
              </td>
            </tr>
            {isOpen && <tr><td colSpan={7}><TicketPanel code={b.code} request={request} accountId={accountId} /></td></tr>}
          </Fragment>;
        })}</tbody>
      </table>
    </div>
    {totalPages > 1 && <nav className="accounting-actions accounting-pagination" aria-label="Booking history pages">
      <button type="button" className="outline-button" disabled={safePage === 0}
        onClick={() => setPage(safePage - 1)}>Previous</button>
      <span role="status">Page {safePage + 1} of {totalPages} · {start + 1}–{start + recent.length} of {sorted.length}</span>
      <button type="button" className="outline-button" disabled={safePage >= totalPages - 1}
        onClick={() => setPage(safePage + 1)}>Next</button>
    </nav>}
  </>;
}

function BridgeSelections() {
  const [data, setData] = useState(null);
  useEffect(() => {
    let active = true;
    fetch('/api/bridge').then(r => r.json()).then(d => active && setData(d)).catch(() => {});
    return () => { active = false; };
  }, []);
  if (!data) return null;
  return <SlipsView data={data}/>;
}

// The code is the product, so it leads the ticket: big enough to read off
// the screen, one tap to copy, one tap to open it loaded in SportyBet.
// A ticket without one carries a small "Manual entry" tag; why there's no
// code is said once, at the top of the section, not twelve times.
function BookingCode({ ticket, id, copied, onCopy }) {
  if (!ticket.bookingCode) return null;
  return <div className="booking-code">
    <div className="booking-code-main">
      <span className="booking-code-label">SportyBet code</span>
      <code className="booking-code-value">{ticket.bookingCode}</code>
      {ticket.codeExpiresAt && <small>Code expires {kickoffTime(ticket.codeExpiresAt)} · odds are SportyBet's, checked when the code was made</small>}
    </div>
    <span className="booking-code-actions">
      <button type="button" className="outline-button booking-code-copy"
        onClick={() => onCopy('code-' + id, ticket.bookingCode)}>
        {copied === 'code-' + id ? 'Copied ✓' : 'Copy code'}</button>
      <a className="outline-button" target="_blank" rel="noreferrer"
        href={ticket.codeUrl || ('https://www.sportybet.com/ng/?c=ng&shareCode=' + ticket.bookingCode)}>
        Open in SportyBet ↗</a>
    </span>
  </div>;
}

const ticketChance = p => !Number.isFinite(p) || p <= 0 ? '—'
  : p >= 1 ? p.toFixed(1) + '%' : p >= 0.01 ? p.toFixed(2) + '%'
  : 'about 1 in ' + Math.round(100 / p).toLocaleString('en-NG');
// Whole-ticket chance from the market's own per-leg estimates.
const wholeTicketChance = legs => legs?.every(l => Number.isFinite(l.probability))
  ? legs.reduce((acc, l) => acc * l.probability / 100, 100) : NaN;
const dayLabel = value => new Intl.DateTimeFormat('en-GB',
  { timeZone: 'Africa/Lagos', day: 'numeric', month: 'short' }).format(new Date(value));
// "21 Dec + 26 Dec" says more than "Next 7 days" ever did.
const windowLabel = legs => {
  const days = [...new Set((legs || []).map(l => dayLabel(l.kickoff)))];
  return days.length <= 2 ? days.join(' + ') : `${days[0]} – ${days.at(-1)}`;
};
const returnsOn1000 = odds => '₦' + Math.round(1000 * odds).toLocaleString('en-NG');

function LegRows({ legs }) {
  return <ul className="leg-rows">
    {legs.map(leg => <li key={leg.fixtureId + leg.label}>
      <span className="leg-main"><strong>{leg.home} vs {leg.away}</strong>
      <small>{leg.label} · {leg.probability.toFixed(1)}%</small>
      <small className="leg-meta">{leg.league} · {kickoffTime(leg.kickoff)}</small></span>
      <span className="leg-odds">{leg.odds.toFixed(2)}</span>
    </li>)}
  </ul>;
}

export function SlipsView({ data }) {
  const [copied, setCopied] = useState('');
  const slips = data.selections?.slips || [];
  const codes = data.selections?.codes;
  const live = codes?.status === 'live';
  async function copy(id, text) {
    try { await navigator.clipboard.writeText(text); setCopied(id); }
    catch { setCopied(''); }
  }
  if (!data.configured.selections) return <p className="status-line">Daily slips aren’t set up yet. Once the fixture feed is configured, today’s tickets will appear here every morning.</p>;
  const allDays = windowLabel(slips.flatMap(s => s.legs));
  return <div className="bridge-selections">
    <div className="section-heading">
      <h2>Bet slips{allDays ? ` — ${allDays}` : ''}</h2>
      <span className={`ticket-status ${live ? 'status-won' : 'status-pending'}`}>
        {live ? 'SportyBet codes ready' : 'Manual entry · no code right now'}</span>
    </div>
    <p className="status-line" role="status">{live
      ? 'Every code came from SportyBet itself and was reloaded to check each selection is really on it.'
      : 'No verified SportyBet codes right now, so copy a slip’s selections and enter them yourself — SportyBet’s odds will differ slightly.'}</p>
    {!slips.length && <p className="status-line">{live
      ? 'Today\'s slips have kicked off or couldn\'t be built under the rules, so their codes aren\'t shown as usable. The ladder below may still have live tickets, and the next daily sync rebuilds everything.'
      : 'No slip clears the rules right now (at least 5 games, combined odds 3.00+, no straight home/away).'}</p>}
    <div className="slip-grid">
      {slips.map(slip => <article key={slip.id} className="daily-slip">
        <div className="slip-head">
          <div>
            <h3>{slip.label}{!slip.bookingCode && <span className="manual-tag">Manual entry</span>}</h3>
            <p className="slip-blurb">{slip.blurb}</p>
          </div>
          <div className="slip-odds">
            <strong>{slip.combinedOdds.toFixed(2)}</strong>
            <small>combined{live ? ' on SportyBet' : ''}</small>
          </div>
        </div>
        <p className="slip-facts">
          <span><b>{ticketChance(wholeTicketChance(slip.legs))}</b> whole ticket</span>
          <span><b>{returnsOn1000(slip.combinedOdds)}</b> back on ₦1,000</span>
          <span>{slip.legs.length} games · {windowLabel(slip.legs)}</span>
        </p>
        {slip.reusesGames && <p className="slip-note">Reuses some games — the day was too thin for a fully distinct slip.</p>}
        <BookingCode ticket={slip} id={slip.id} copied={copied} onCopy={copy}/>
        <LegRows legs={slip.legs}/>
        <button type="button" className={slip.bookingCode ? 'text-button slip-copy' : 'outline-button slip-copy'}
          onClick={() => copy(slip.id, slip.copyText)}>
          {copied === slip.id ? 'Copied ✓' : 'Copy selections'}</button>
      </article>)}
    </div>
    <OddsLadder ladder={data.selections?.ladder} live={live} copied={copied} onCopy={copy}/>
    <details className="how-it-works"><summary>Data and sources</summary>
      {codes?.syncStatus?.message && <p><strong>SportyBet code sync:</strong> {plainCopy(codes.syncStatus.message)}</p>}
      {data.selections && <p>{plainCopy(data.selections.source)} · updated {dateTime(data.selections.fetchedAt)}. {plainCopy(data.selections.note)}</p>}
      {data.oddspapi?.configured && <p>Fixtures sync once a day into Voltron’s database
        {data.oddspapi.lastSyncAt ? `, last at ${dateTime(data.oddspapi.lastSyncAt)}` : ''}.
        {data.oddspapi.fallbackReason ? ` Right now you're seeing the bridge fallback (${plainCopy(data.oddspapi.fallbackReason)}).` : ''}
        {data.oddspapi.lastError ? ` Last sync problem: ${plainCopy(data.oddspapi.lastError)}` : ''}</p>}
      {live && codes.sync && <p>Codes generated {dateTime(codes.generatedAt)} from {codes.sync.bookableFixtures} of {codes.sync.storedFixtures} stored fixtures SportyBet listed ({codes.sync.codes} verified codes).</p>}
      <p>Each ticket is built from the strongest legs in the stored pool under the same rules — no straight home/away, one leg per game, pre-match only, today first. The chance on each ticket is the whole ticket’s, from the market’s own estimates, so the big tiers are long shots, not plans.</p>
    </details>
  </div>;
}

function OddsLadder({ ladder, live, copied, onCopy }) {
  const [open, setOpen] = useState(null);
  if (!Array.isArray(ladder) || !ladder.length) return null;
  return <div className="odds-ladder">
    <div className="section-heading"><h2>Tickets by odds — 5 to 1,000</h2>
      <span>The big tiers are long shots, not plans</span></div>
    <ul className="ladder-tiers">
      {ladder.map(tier => tier.unavailable
        ? <li key={tier.target} className="ladder-tier ladder-unavailable">
            <span className="ladder-name"><strong>{tier.label}</strong><small>{plainCopy(tier.reason)}</small></span>
            <span className="ticket-status status-void">Not reachable today</span>
          </li>
        : <li key={tier.target} className={`ladder-tier ${open === tier.target ? 'open' : ''}`}>
            <span className="ladder-name"><strong>{tier.label}</strong>
              <small>{tier.legs.length} games · {windowLabel(tier.legs)}{tier.longShot ? ' · long shot' : ''}{!tier.bookingCode ? ' · manual entry' : ''}</small></span>
            <span className="ladder-figure"><b>{tier.combinedOdds.toLocaleString('en-NG', { minimumFractionDigits: 2 })}</b><small>combined{live ? ' on SportyBet' : ''}</small></span>
            <span className="ladder-figure"><b>{ticketChance(tier.ticketProbability)}</b><small>whole ticket</small></span>
            <span className="ladder-actions">
              <button type="button" className="outline-button" aria-expanded={open === tier.target}
                onClick={() => setOpen(open === tier.target ? null : tier.target)}>
                {open === tier.target ? 'Hide games' : `Show ${tier.legs.length} games`}</button>
              <button type="button" className="text-button"
                onClick={() => onCopy('ladder-' + tier.target, tier.copyText)}>
                {copied === 'ladder-' + tier.target ? 'Copied ✓' : 'Copy selections'}</button>
            </span>
            {(tier.bookingCode || open === tier.target) && <div className="ladder-body">
              <BookingCode ticket={tier} id={'ladder-' + tier.target} copied={copied} onCopy={onCopy}/>
              {open === tier.target && <LegRows legs={tier.legs}/>}
            </div>}
          </li>)}
    </ul>
  </div>;
}
