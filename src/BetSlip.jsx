import { useEffect, useRef, useState } from 'react';
import './bet-slip.css';

const asDate = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Africa/Lagos', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit',
});

export default function BetSlip({ open, picks, api, onClose, onRemove, saving }) {
  const dialog = useRef(null);
  const [booking, setBooking] = useState(null);
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState(null);
  const [stake, setStake] = useState('');
  const signature = JSON.stringify(picks.map(pick => pick.id));
  const current = booking?.signature === signature && booking.result.expiresAt > Date.now() ? booking.result : null;
  const combinedOdds = current?.selections.reduce((total, selection) => total * selection.odds, 1) ?? null;
  const potentialReturn = combinedOdds && Number(stake) > 0 ? Number(stake) * combinedOdds : null;
  // Before a code exists, the model's fair odds still tell the user what
  // the slip is roughly worth. Labelled an estimate, because it is one.
  const estimatedOdds = !current && picks.length && picks.every(p => Number(p.probability) > 0)
    ? picks.reduce((total, p) => total * 100 / Number(p.probability), 1) : null;
  const mixed = new Set(picks.map(pick => pick.kind === 'live' ? 'live' : 'prematch')).size > 1;

  useEffect(() => {
    if (!open) return;
    const panel = dialog.current;
    panel.showModal();
    return () => panel.close();
  }, [open]);

  async function generate() {
    setFeedback(null);
    setBooking(null);
    setBusy(true);
    try {
      const result = await api('/api/slips', { method: 'POST', body: JSON.stringify({ ids: picks.map(pick => pick.id) }) });
      setBooking({ signature, result });
    } catch (error) {
      setFeedback({ signature, error: true, message: error.message });
    } finally {
      setBusy(false);
    }
  }

  async function copy(text, message) {
    try {
      await navigator.clipboard.writeText(text);
      setFeedback({ signature, message });
    } catch {
      setFeedback({ signature, error: true, message: 'Clipboard unavailable. You can select and copy the code manually.' });
    }
  }

  return <dialog ref={dialog} className="drawer-panel sporty-slip" aria-labelledby="sporty-slip-title"
    onCancel={event => { event.preventDefault(); onClose(); }}
    onClick={event => { if (event.target === event.currentTarget) {
      const box = event.currentTarget.getBoundingClientRect();
      if (event.clientX < box.left || event.clientX > box.right || event.clientY < box.top || event.clientY > box.bottom) onClose();
    } }}>
    <div className="drawer-header">
      <div><h2 id="sporty-slip-title">SportyBet slip</h2><p>Nigeria · {picks.length} {picks.length === 1 ? 'selection' : 'selections'}</p></div>
      <button className="close-button" type="button" aria-label="Close slip" onClick={onClose}>×</button>
    </div>
    {picks.length ? <ul className="slip-selections">{picks.map(pick => {
      const odds = current?.selections.find(selection => selection.id === pick.id)?.odds;
      return <li className="drawer-pick" key={pick.id}>
        <div>
          <strong>{pick.home} vs {pick.away}</strong>
          <p>{pick.label}</p>
          <small>{pick.kind === 'live' ? 'In-play' : 'Pre-match'} · {odds == null ? `${Number(pick.probability).toFixed(1)}% model estimate` : `SportyBet odds ${odds.toFixed(2)} at booking`}</small>
        </div>
        <button className="remove-pick" disabled={busy || saving} onClick={() => onRemove(pick)} aria-label={`Remove ${pick.label} for ${pick.home} vs ${pick.away}`}>Remove</button>
      </li>;
    })}</ul> : <p>Add a prediction from a match card to start your slip.</p>}
    <div className="drawer-footer">
      {picks.length > 0 && <label className="slip-stake-field">Stake to place on SportyBet (₦)<input type="number" min="1" step="1" inputMode="decimal" value={stake} onChange={event => setStake(event.target.value)} placeholder="Enter your stake"/></label>}
      {estimatedOdds && <div className="slip-return" aria-live="polite"><span>Estimated combined odds <strong>{estimatedOdds.toFixed(2)}</strong></span>{Number(stake) > 0 && <span>Estimated return <strong>₦{Math.round(Number(stake) * estimatedOdds).toLocaleString('en-NG')}</strong></span>}<small>From the model’s fair odds, not SportyBet’s price. The verified odds appear with your code.</small></div>}
      {current && combinedOdds && <div className="slip-return" aria-live="polite"><span>Verified combined odds <strong>{combinedOdds.toFixed(2)}</strong></span>{potentialReturn != null && <span>Potential gross return <strong>₦{potentialReturn.toLocaleString('en-NG', { maximumFractionDigits: 2 })}</strong></span>}</div>}
      {picks.length > 0 && <p className="slip-hint">One selection per match. Pre-match and live games are never mixed on the same ticket.</p>}
      {mixed && <p className="slip-error" role="alert">This slip mixes pre-match and live games. Remove one type before generating a code.</p>}
      <button className="primary-button" disabled={!picks.length || mixed || busy || saving || (picks.some(pick => pick.kind === 'live') && !(Number(stake) > 0))} onClick={generate}>
        {busy ? 'Verifying selections with SportyBet…' : current ? 'Generate new booking code' : 'Generate booking code'}
      </button>
      {current && <section className="code-result" aria-label="Verified SportyBet booking code">
        <small>SportyBet booking code</small>
        <p className="code-value">{current.code}</p>
        <p>Paste into SportyBet’s <strong>Booking Code</strong> field and select <strong>Load</strong>.</p>
        {stake && <p>Enter your stake of <strong>₦{Number(stake).toLocaleString('en-NG')}</strong> on SportyBet after loading the code. The amount is not placed automatically.</p>}
        <p className="slip-hint">Code expires {asDate.format(current.expiresAt)} WAT. Live markets can close before then.</p>
        <div className="slip-actions">
          <button className="outline-button" onClick={() => copy(current.code, 'Booking code copied.')}>Copy booking code</button>
          <a href={current.url} target="_blank" rel="noreferrer">Open in SportyBet ↗</a>
        </div>
      </section>}
      {feedback?.signature === signature && <p className={feedback.error ? 'slip-error' : 'slip-hint'} role={feedback.error ? 'alert' : 'status'}>{feedback.message}</p>}
    </div>
  </dialog>;
}
