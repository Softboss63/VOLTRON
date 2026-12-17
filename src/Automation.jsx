import { Fragment, useEffect, useRef, useState } from 'react';

const dateTime = value => new Date(value).toLocaleString('en-GB', {
  timeZone: 'Africa/Lagos', dateStyle: 'medium', timeStyle: 'medium'
}) + ' WAT';

const kickoffTime = value => new Date(value).toLocaleString('en-GB', {
  timeZone: 'Africa/Lagos', day: 'numeric', month: 'short',
  hour: '2-digit', minute: '2-digit',
}) + ' WAT';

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

  const statusLabel = s => ({
    won: '✅ Won', lost: '❌ Lost', void: '↩ Void', pending: '⏳ Pending',
  }[s] || s);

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
  const [phone, setPhone] = useState(null);
  const [busy, setBusy] = useState(false);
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
        setState(data);
        setError('');
      } catch (e) {
        if (!controller.signal.aborted && id === sequence.current) setError('Could not refresh automation. ' + e.message);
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
      if ('phone' in body) { setPhone(null); setNotice('WhatsApp number saved.'); }
    } catch (e) { setNotice('Change not confirmed. ' + e.message); }
    finally { setBusy(false); }
  }

  return <section className="accounting-panel auto-mode" aria-labelledby="auto-mode-title">
    <div className="auto-line">
      <h2 id="auto-mode-title">Automated bookings</h2>
      {state && <button type="button" className="outline-button" role="switch" aria-label="Automated bookings"
        aria-checked={state.enabled} disabled={busy || (!state.scheduled && !state.enabled)}
        onClick={() => update({ enabled: !state.enabled })}>{state.enabled ? 'On' : 'Off'}</button>}
    </div>
    <p className="accounting-hint">Scans every minute. Generates a pre-match booking for each qualifying daily fixture and a live booking for each qualifying in-play match throughout the day. Ranks model estimates of 70% or more, verifies each code with SportyBet, and skips any fixture already booked. Load a code into SportyBet to place the bet — no wager is placed automatically.</p>
    {error && <p className="accounting-warning" role="alert">{error}</p>}
    {state && <>
      <p role="status">{!state.scheduled ? 'No background worker on this server.' : !state.enabled ? 'Automatic scans off.' :
        state.checkedAt ? dateTime(state.checkedAt) + ' · ' + state.status : 'Waiting for the first scan…'}</p>
      <form onSubmit={event => { event.preventDefault(); update({ phone: phone ?? state.phone }); }}>
        <div className="auto-line">
          <label>WhatsApp number<input type="tel" autoComplete="tel" placeholder="+234…" maxLength={24}
            value={phone ?? state.phone} onChange={e => setPhone(e.target.value)}/></label>
          <button className="outline-button" disabled={busy || phone === null}>Save number</button>
        </div>
      </form>
      <p className="accounting-hint">The number is stored for future use. Automatic WhatsApp delivery is not yet active — bookings appear here as they are generated.</p>
      {notice && <p role="status">{notice}</p>}
      <h3>Booking history</h3>
      <BookingHistory bookings={state.bookings} openTicket={openTicket} setOpenTicket={setOpenTicket}
        accountId={accountId} request={request}/>
    </>}
  </section>;
}

export function BookingHistory({ bookings, openTicket, setOpenTicket, accountId, request }) {
  if (!Array.isArray(bookings)) return <p className="accounting-warning" role="status">History is temporarily unavailable.</p>;
  if (!bookings.length) return <p className="accounting-hint">Verified codes will appear here.</p>;
  const recent = [...bookings].sort((a, b) =>
    (Date.parse(b?.created_at) || 0) - (Date.parse(a?.created_at) || 0)).slice(0, 10);
  return <div className="accounting-table-scroll auto-history-scroll" role="region" aria-label="Recent booking history" tabIndex={0}>
    <table className="accounting-table auto-history-table">
      <caption>Showing {recent.length} most recent {recent.length === 1 ? 'booking' : 'bookings'} · newest first</caption>
      <thead><tr>
        <th scope="col">Booked (WAT)</th><th scope="col">Games</th><th scope="col">Type</th>
        <th scope="col">Suggested stake</th><th scope="col">Booking code</th><th scope="col">Details</th>
      </tr></thead>
      <tbody>{recent.map((record, index) => {
        // Older API responses use a singular selection; refresh can restore either shape.
        const selections = Array.isArray(record?.selections) ? record.selections
          : record?.selection && typeof record.selection === 'object' ? [record.selection] : [];
        if (!selections.length || !selections.every(s => s && Number.isFinite(s.probability))) {
          return <tr key={record?.code || index}><td colSpan={6}>
            <p className="accounting-hint" role="status">Saved record details are unavailable.</p>
          </td></tr>;
        }
        const b = { ...record, selections };
        const expired = Date.parse(b.expires_at) <= Date.now();
        const isOpen = openTicket === b.code;
        return <Fragment key={b.code}>
          <tr>
            <td>{dateTime(b.created_at)}</td>
            <td className="auto-history-games">
              <ul>
            {b.selections.map((s, i) => (
              <li key={i}>
                <strong>{s.home} vs {s.away}</strong>
                <small>{s.label} · {s.probability.toFixed(1)}% estimate</small>
              </li>
            ))}
              </ul>
              {b.selections[0]?.odds && <small className="auto-history-odds">Combined odds at booking: {b.selections.reduce((acc, s) => acc * (s.odds ?? 1), 1).toFixed(2)}</small>}
            </td>
            <td>{b.kind === 'live' ? 'Live' : 'Pre-match'}{expired && <small>Expired</small>}</td>
            <td>₦{(b.stake / 100).toFixed(2)}</td>
            <td><code className="code-chip">{b.code}</code></td>
            <td><div className="auto-history-actions">
              <button className="outline-button" aria-expanded={isOpen}
                onClick={() => setOpenTicket(isOpen ? null : b.code)}>
                {isOpen ? 'Hide ticket' : 'View ticket'}
              </button>
              <a href={'https://www.sportybet.com/ng/?shareCode=' + b.code}
                target="_blank" rel="noreferrer">Open on SportyBet ↗</a>
            </div></td>
          </tr>
          {isOpen && <tr><td colSpan={6}><TicketPanel code={b.code} request={request} accountId={accountId} /></td></tr>}
        </Fragment>;
      })}</tbody>
    </table>
  </div>;
}
