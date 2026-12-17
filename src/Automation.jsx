import { useEffect, useRef, useState } from 'react';

const dateTime = value => new Date(value).toLocaleString('en-GB', {
  timeZone: 'Africa/Lagos', dateStyle: 'medium', timeStyle: 'medium'
}) + ' WAT';

export default function Automation({ accountId, request }) {
  const [state, setState] = useState(null);
  const [phone, setPhone] = useState(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');
  const [alerts, setAlerts] = useState(false);
  const seen = useRef(null);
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
        for (const b of data.bookings) {
          if (alerts && data.enabled && seen.current && !seen.current.has(b.code) && Date.parse(b.expires_at) > Date.now()) {
            try { new Notification('Voltron booking', { body: b.message, tag: b.code }); }
            catch { setAlerts(false); setNotice('Desktop alerts unavailable. Check bookings here.'); }
          }
        }
        seen.current = new Set(data.bookings.map(b => b.code));
      } catch (e) {
        if (!controller.signal.aborted && id === sequence.current) setError('Could not refresh automation. ' + e.message);
      }
    }
    poll();
    const timer = setInterval(poll, 15000);
    return () => { clearInterval(timer); controller.abort(); };
  }, [accountId, busy, request, alerts]);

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
  async function toggleAlerts() {
    if (alerts) return setAlerts(false);
    try {
      if (await Notification.requestPermission() === 'granted') return setAlerts(true);
    } catch { /* Unsupported in some mobile browsers. */ }
    setNotice('Allow notifications in your browser to receive desktop alerts.');
  }
  async function copy(message) {
    try { await navigator.clipboard.writeText(message); setNotice('Message copied.'); }
    catch { setNotice('Select the booking text to copy it manually.'); }
  }
  return <section className="accounting-panel auto-mode" aria-labelledby="auto-mode-title">
    <div className="auto-line">
      <h2 id="auto-mode-title">Automated bookings</h2>
      {state && <button type="button" className="outline-button" role="switch" aria-label="Automated bookings"
        aria-checked={state.enabled} disabled={busy || (!state.scheduled && !state.enabled)}
        onClick={() => update({ enabled: !state.enabled })}>{state.enabled ? 'On' : 'Off'}</button>}
    </div>
    <p className="accounting-hint">Scans every minute. Generates a pre-match booking for each qualifying daily fixture and a live booking for each qualifying in-play match throughout the day. Ranks model estimates of 70% or more, verifies each code with SportyBet, and skips any fixture already booked. No wagers are placed automatically — load the code into SportyBet to place the bet.</p>
    {error && <p className="accounting-warning" role="alert">{error}</p>}
    {state && <>
      <p role="status">{!state.scheduled ? 'No background worker on this server.' : !state.enabled ? 'Automatic scans off.' :
        state.checkedAt ? dateTime(state.checkedAt) + ' · ' + state.status : 'Waiting for the first scan…'}</p>
      <form onSubmit={event => { event.preventDefault(); update({ phone: phone ?? state.phone }); }}>
        <div className="auto-line">
          <label>WhatsApp number<input type="tel" autoComplete="tel" placeholder="+234…" maxLength={24}
            value={phone ?? state.phone} onChange={e => setPhone(e.target.value)}/></label>
          <button className="outline-button" disabled={busy || phone === null}>Save number</button>
          {'Notification' in window && <button type="button" className="outline-button" aria-pressed={alerts}
            onClick={toggleAlerts}>{alerts ? 'Turn off desktop alerts' : 'Enable desktop alerts'}</button>}
        </div>
      </form>
      <p className="accounting-hint">WhatsApp drafts require you to press Send. Desktop alerts show the code and stake while Accounting is open. Suggested stakes use your recorded balance, not your SportyBet wallet.</p>
      {notice && <p role="status">{notice}</p>}
      <h3>Booking history</h3>
      {!state.bookings.length && <p className="accounting-hint">Verified codes will appear here.</p>}
      {state.bookings.map(b => {
        const expired = Date.parse(b.expires_at) <= Date.now();
        return <article className="auto-booking" key={b.code}>
          <div className="auto-line"><strong>{dateTime(b.created_at)}</strong>
            <span>{expired ? 'Review window closed' : 'Check odds before use'}</span></div>
          <p>{b.message}</p>
          <small>Model estimate: {b.selection.probability.toFixed(1)}% · Odds at booking: {b.selection.odds.toFixed(2)} · {b.kind === 'live' ? 'Live score and clock' : 'Pre-match baseline'}</small>
          {!expired && <div className="auto-line">
            <button className="outline-button" onClick={() => copy(b.message)}>Copy message</button>
            {state.phone && phone === null && <a rel="noreferrer" target="_blank"
              href={'https://wa.me/' + state.phone.slice(1) + '?text=' + encodeURIComponent(b.message)}>Open WhatsApp draft ↗</a>}
          </div>}
        </article>;
      })}
    </>}
  </section>;
}
