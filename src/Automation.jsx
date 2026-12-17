import { Fragment, useEffect, useRef, useState } from 'react';

const dateTime = value => new Date(value).toLocaleString('en-GB', {
  timeZone: 'Africa/Lagos', dateStyle: 'medium', timeStyle: 'medium'
}) + ' WAT';

const kickoffTime = value => new Date(value).toLocaleString('en-GB', {
  timeZone: 'Africa/Lagos', day: 'numeric', month: 'short',
  hour: '2-digit', minute: '2-digit',
}) + ' WAT';

const resultBadge = r => ({ won: 'Won', lost: 'Lost' }[r] || null);
const BOOKINGS_PAGE_SIZE = 5;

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

  async function settle(code, result) {
    setActionBusy(code); setNotice(''); setError('');
    try {
      const body = result === 'auto' ? { autoSettle: true } : { result };
      const data = await request(accountId, `/automation/${encodeURIComponent(code)}`, { method: 'PATCH', body });
      setState(data);
      setNotice(result === 'auto' ? 'Ticket settled from SportyBet.' : `Marked as ${result}.`);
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

  return <section className="accounting-panel auto-mode" aria-labelledby="auto-mode-title">
    <div className="auto-line">
      <h2 id="auto-mode-title">Automated bookings</h2>
      {state && <button type="button" className="outline-button" role="switch" aria-label="Automated bookings"
        aria-checked={state.enabled} disabled={busy || (!state.scheduled && !state.enabled)}
        onClick={() => update({ enabled: !state.enabled })}>{state.enabled ? 'On' : 'Off'}</button>}
    </div>
    <p className="accounting-hint">Scans every minute. Builds multi-game pre-match and live tickets at minimum 3.00 combined odds. No straight home/away win selections; other markets are allowed. No fixture or option repeats across tickets. Load the code into SportyBet to place the bet.</p>
    {error && <p className="accounting-warning" role="alert">{error}</p>}

    {state && <>
      <p role="status">{!state.scheduled ? 'No background worker on this server.' : !state.enabled ? 'Automatic scans off.' :
        state.checkedAt ? dateTime(state.checkedAt) + ' · ' + state.status : 'Waiting for the first scan…'}</p>

      <TelegramConnect accountId={accountId} linked={state.telegramLinked} request={request} onUpdate={setState}/>

      {notice && <p role="status">{notice}</p>}

      <BookingHistory bookings={state.bookings} openTicket={openTicket} setOpenTicket={setOpenTicket}
        accountId={accountId} request={request} actionBusy={actionBusy} onSettle={settle} onRemove={remove}/>
    </>}
  </section>;
}

function TelegramConnect({ accountId, linked, request, onUpdate }) {
  const token = process.env?.TELEGRAM_BOT_USERNAME; // injected via vite define if set
  const botName = typeof window !== 'undefined' && window.__VOLTRON_BOT__ ? window.__VOLTRON_BOT__ : null;
  const deepLink = `https://t.me/${botName || 'your_bot'}?start=${accountId}`;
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
    <strong>Telegram notifications</strong>
    {linked
      ? <><span className="tg-linked">Connected</span>
          <button className="outline-button" disabled={busy} onClick={disconnect}>Disconnect</button></>
      : <><span className="tg-unlinked">Not connected</span>
          <a className="outline-button" href={deepLink} target="_blank" rel="noreferrer">
            Connect Telegram ↗
          </a></>}
    <p className="accounting-hint">
      {linked
        ? 'New booking codes are sent to your Telegram chat automatically.'
        : <>Open the bot and send <code>/start</code> — it links this account automatically via the deep link above.</>}
    </p>
    {notice && <p role="status">{notice}</p>}
  </div>;
}

export function BookingHistory({ bookings, openTicket, setOpenTicket, accountId, request, actionBusy, onSettle, onRemove }) {
  const [page, setPage] = useState(0);
  if (!Array.isArray(bookings)) return <p className="accounting-warning" role="status">History is temporarily unavailable.</p>;
  if (!bookings.length) return <p className="accounting-hint">Verified codes will appear here. Unsettled tickets are removed after 12 hours.</p>;
  const sorted = [...bookings].sort((a, b) =>
    (Date.parse(b?.created_at) || 0) - (Date.parse(a?.created_at) || 0));
  const totalPages = Math.max(1, Math.ceil(sorted.length / BOOKINGS_PAGE_SIZE));
  const safePage = Math.min(page, totalPages - 1);
  const start = safePage * BOOKINGS_PAGE_SIZE;
  const recent = sorted.slice(start, start + BOOKINGS_PAGE_SIZE);
  return <>
    <h3>Booking history</h3>
    <div className="accounting-table-scroll auto-history-scroll" role="region" aria-label="Booking history" tabIndex={0}>
      <table className="accounting-table auto-history-table">
        <caption>Showing {start + 1}–{start + recent.length} of {sorted.length} {sorted.length === 1 ? 'booking' : 'bookings'} · newest first</caption>
        <thead><tr>
          <th scope="col">Booked (WAT)</th><th scope="col">Games</th><th scope="col">Type</th>
          <th scope="col">Suggested stake</th><th scope="col">Code</th><th scope="col">Result</th><th scope="col">Actions</th>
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
              <td>{dateTime(b.created_at)}</td>
              <td className="auto-history-games">
                <ul>
                  {b.selections.map((s, i) => (
                    <li key={i}>
                      <strong>{s.home} vs {s.away}</strong>
                      <small>{s.label} · {s.probability.toFixed(1)}%</small>
                    </li>
                  ))}
                </ul>
                {b.selections.every(s => Number.isFinite(s.odds) && s.odds > 1) &&
                  <small className="auto-history-odds">
                    Combined odds: <strong>{b.selections.reduce((acc, s) => acc * s.odds, 1).toFixed(2)}</strong>
                  </small>}
              </td>
              <td><span className="ticket-status status-void">{b.kind === 'live' ? 'Live' : 'Pre-match'}</span>{expired && !b.result && <small className="auto-expired">Expired</small>}</td>
              <td className="auto-history-stake">₦{(b.stake / 100).toFixed(2)}</td>
              <td><code className="code-chip">{b.code}</code></td>
              <td>
                {badge
                  ? <span className={`ticket-status status-${b.result}`}>{badge}</span>
                  : <span className="ticket-status status-pending">Pending</span>}
              </td>
              <td>
                <div className="auto-history-actions">
                  <button className="outline-button" aria-expanded={isOpen}
                    onClick={() => setOpenTicket(isOpen ? null : b.code)}>
                    {isOpen ? 'Hide' : 'View ticket'}
                  </button>
                  <a href={'https://www.sportybet.com/ng/?shareCode=' + b.code}
                    target="_blank" rel="noreferrer" className="outline-button">SportyBet ↗</a>
                  {!b.result && <>
                    <button className="outline-button settle-btn settle-won" disabled={isBusy}
                      onClick={() => onSettle(b.code, 'won')}>Won</button>
                    <button className="outline-button settle-btn settle-lost" disabled={isBusy}
                      onClick={() => onSettle(b.code, 'lost')}>Lost</button>
                    <button className="outline-button settle-btn settle-auto" disabled={isBusy}
                      title="Check result from SportyBet"
                      onClick={() => onSettle(b.code, 'auto')}>Auto-settle</button>
                  </>}
                  <button className="outline-button remove-btn" disabled={isBusy}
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
