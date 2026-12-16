import { useEffect, useRef, useState } from 'react';
import './accounting.css';

const pageSize = 100;
const currency = new Intl.NumberFormat('en-NG', { style: 'currency', currency: 'NGN' });
const money = cents => currency.format(cents / 100);
const amount = cents => (cents / 100).toFixed(2);
const today = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Lagos' }).format(new Date());
const newTicket = () => ({ id: crypto.randomUUID(), date: today(), status: 'pending', stake: '', payout: '', note: '', bookingCode: '' });
const initialQuery = { from: '', to: '', sort: 'desc', offset: 0 };
const statuses = { pending: 'Pending', won: 'Won', lost: 'Lost', void: 'Void' };
const settingsFields = {
  openingBalance: 'Opening balance',
  maxStake: 'Stake limit per ticket',
  monthlyStakeBudget: 'Monthly stake budget',
  monthlyLossLimit: 'Monthly net loss limit',
};

async function request(accountId, path, { method = 'GET', body, signal } = {}) {
  const response = await fetch('/api/accounting' + path, {
    method, signal, headers: { 'Content-Type': 'application/json', 'X-Slip-ID': accountId },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || 'The accounting request failed.');
  return data;
}

function AmountField({ label, value, onChange, positive = false, required = true }) {
  return <label>{label}
    <input type="number" inputMode="decimal" min={positive ? '0.01' : '0'} max="999999999.99" step="0.01"
      value={value} onChange={event => onChange(event.target.value)} required={required}/>
  </label>;
}

function SettingsForm({ settings, busy, onSave }) {
  const [fields, setFields] = useState(() => ({
    ...Object.fromEntries(Object.keys(settingsFields).map(key => [key, amount(settings[key])])),
  }));
  const change = (key, value) => setFields(previous => ({ ...previous, [key]: value }));

  return <form onSubmit={event => { event.preventDefault(); onSave(fields); }}>
    <fieldset disabled={busy}>
      <div className="accounting-fields">
        {Object.entries(settingsFields).map(([key, label]) =>
          <AmountField key={key} label={label} value={fields[key]} onChange={value => change(key, value)} required={false}/>)}
      </div>
      <p className="accounting-hint">Amounts are in naira. Enter zero to turn off a limit or target.</p>
      <button className="primary-button">Save settings</button>
    </fieldset>
  </form>;
}

const journeyStyles = {
  steady: { label: 'Steady percentage', description: 'Prioritize smaller, consistent exposure.', base: .5, build: .5, compound: .5, protect: .25 },
  balanced: { label: 'Balanced growth', description: 'Blend a measured start with modest compounding.', base: .5, build: .75, compound: 1, protect: .5 },
  growth: { label: 'Fast target · high risk', description: 'Higher exposure; greater chance of a sharp drawdown.', base: .75, build: 1, compound: 1.5, protect: .75 },
};
const journeyStages = [
  { id: 'base', from: 0, to: 25, label: 'Protect the base', method: 'Flat unit', action: 'Keep the unit small and fixed from starting capital.' },
  { id: 'build', from: 25, to: 50, label: 'Build steadily', method: 'Bankroll percentage', action: 'Size from the current bankroll, with a hard exposure cap.' },
  { id: 'compound', from: 50, to: 75, label: 'Measured compounding', method: 'Fractional compounding', action: 'At the 50% profit milestone, size from the updated bankroll.' },
  { id: 'protect', from: 75, to: 100, label: 'Protect progress', method: 'Reduced fractional unit', action: 'Reduce the percentage as you approach the target.' },
];
const dateAfter = (date, days) => {
  const result = new Date(`${date}T12:00:00`);
  result.setDate(result.getDate() + days);
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Lagos' }).format(result);
};
const daysBetween = (start, end) => Math.max(1, Math.round((Date.parse(`${end}T12:00:00`) - Date.parse(`${start}T12:00:00`)) / 86400000) + 1);

function GoalJourney({ data, busy, onBuild, feedback }) {
  const [capital, setCapital] = useState(data.settings.openingBalance ? amount(data.settings.openingBalance) : '');
  const [target, setTarget] = useState(data.settings.targetProfit ? amount(data.settings.targetProfit) : '');
  const [days, setDays] = useState(data.settings.goalEnd ? daysBetween(data.settings.goalStart, data.settings.goalEnd) : 30);
  const [style, setStyle] = useState(data.settings.goalStyle || 'balanced');
  const setupRequired = !data.settings.openingBalance || !data.settings.targetProfit;
  const currentBalance = Math.max(0, data.balance) / 100;
  const startingCapital = Math.max(0, Number(capital) || data.settings.openingBalance / 100);
  const targetProfit = Math.max(0, Number(target) || 0);
  const netProgress = data.goal.net / 100;
  const remainingProfit = Math.max(0, targetProfit - netProgress);
  const progress = targetProfit > 0 ? Math.max(0, Math.min(100, netProgress / targetProfit * 100)) : 0;
  const dayCount = Math.max(1, Number(days) || 1);
  const remainingDays = !setupRequired && data.settings.goalEnd
    ? Math.max(1, daysBetween(today(), data.settings.goalEnd)) : dayCount;
  const finalMultiple = startingCapital > 0 ? (startingCapital + targetProfit) / startingCapital : 0;
  const setupDailyGrowth = startingCapital > 0 && targetProfit > 0
    ? finalMultiple ** (1 / dayCount) - 1 : 0;
  const requiredDailyGrowth = currentBalance > 0 && remainingProfit > 0
    ? ((currentBalance + remainingProfit) / currentBalance) ** (1 / remainingDays) - 1 : 0;
  const phase = journeyStages.find(stage => progress < stage.to) || journeyStages[journeyStages.length - 1];
  const targetReached = progress >= 100;
  const stylePlan = journeyStyles[style] || journeyStyles.balanced;
  const stakeRate = stylePlan[phase.id];
  const unitBasis = phase.id === 'base' ? startingCapital : currentBalance;
  const unitStake = targetReached ? 0 : Math.min(unitBasis * stakeRate / 100, currentBalance * .02);
  const recentSettledStakes = (data.recentSettledStakes || []).map(stake => stake / 100).sort((a, b) => a - b);
  const middle = Math.floor(recentSettledStakes.length / 2);
  const typicalHistoryStake = recentSettledStakes.length
    ? recentSettledStakes.length % 2 ? recentSettledStakes[middle] : (recentSettledStakes[middle - 1] + recentSettledStakes[middle]) / 2
    : null;
  const historyScaledStake = typicalHistoryStake == null ? unitStake : typicalHistoryStake * (startingCapital > 0 ? currentBalance / startingCapital : 0);
  const stakeLimit = data.settings.maxStake > 0 ? data.settings.maxStake / 100 : Infinity;
  const suggestedStake = targetReached ? 0 : Math.min(historyScaledStake, unitStake, stakeLimit);
  function submit(event) {
    event.preventDefault();
    const start = today();
    const count = Math.min(365, Math.max(1, Number(days) || 30));
    onBuild({ ...data.settings, openingBalance: capital, targetProfit: target, goalStyle: style,
      goalStart: start, goalEnd: dateAfter(start, count - 1) });
  }

  return <section className="accounting-journey" aria-labelledby="journey-title">
    <div className="journey-intro">
      <div><span className="journey-kicker">Your bankroll journey</span><h2 id="journey-title">A plan that adapts at each milestone.</h2>
        <p>Set the bankroll you’re willing to risk, your profit target, and the pace you prefer. The plan changes as your recorded results move forward.</p></div>
      <div className="journey-balance"><span>Current bankroll</span><strong>{money(data.balance)}</strong></div>
    </div>
    {setupRequired ? <form className="journey-form journey-setup" onSubmit={submit}>
      <span className="journey-step">Start here · set your boundaries</span><h3>What are you working with?</h3>
      <div className="journey-inputs">
        <label>Starting capital (₦)<input type="number" inputMode="decimal" min="1" max="999999999.99" step="0.01" value={capital} onChange={event => setCapital(event.target.value)} required/></label>
        <label>Profit target (₦)<input type="number" inputMode="decimal" min="1" max="999999999.99" step="0.01" value={target} onChange={event => setTarget(event.target.value)} required/></label>
        <label>Timeframe (days)<input type="number" inputMode="numeric" min="1" max="365" value={days} onChange={event => setDays(event.target.value)} required/></label>
      </div>
      <fieldset className="pattern-picker" disabled={busy}><legend>What kind of pace are you aiming for?</legend>
        <div className="pattern-grid">{Object.entries(journeyStyles).map(([key, item]) => <button key={key} type="button" aria-pressed={style === key} className={`pattern-card ${style === key ? 'selected' : ''}`} onClick={() => setStyle(key)}><span className="pattern-card-title">{item.label}</span><span className="pattern-description">{item.description}</span></button>)}</div>
      </fieldset>
      {startingCapital > 0 && targetProfit > 0 && <><div className="setup-preview"><div><span>Target bankroll</span><strong>{finalMultiple.toFixed(2)}× starting capital</strong></div><div><span>Required compounded pace</span><strong>{(setupDailyGrowth * 100).toFixed(2)}% / day</strong></div><p>This is the mathematical growth rate needed if gains compounded every day. It is not a betting forecast or a likely outcome.</p></div>{setupDailyGrowth > .1 && <p className="accounting-warning journey-risk">This timeframe requires more than 10% compounded growth each day. That is an extreme, highly speculative target—consider a longer period or lower target.</p>}</>}
      <p className="journey-caution">Only use money you can afford to lose. Staking systems can manage exposure; they cannot create an advantage or guarantee a return.</p>
      <button className="primary-button" disabled={busy || !capital || !target || !days}>Build my journey</button>
    </form> : <>
      <div className="journey-progress">
        <div className="journey-progress-heading"><div><span>Profit target progress</span><strong>{money(data.goal.net)} <small>of {money(data.settings.targetProfit)}</small></strong></div><b>{progress.toFixed(0)}%</b></div>
        <div className="journey-track" role="progressbar" aria-label="Profit target progress" aria-valuemin="0" aria-valuemax="100" aria-valuenow={progress}><span style={{ width: `${progress}%` }}/></div>
        <div className="journey-milestones">{[25, 50, 75, 100].map(mark => <div key={mark} className={progress >= mark ? 'reached' : ''}><span>{mark}%</span><small>{money(Math.round(data.settings.targetProfit * mark / 100))}</small></div>)}</div>
      </div>
      <div className="journey-active-phase"><div className="phase-index">{journeyStages.findIndex(item => item.id === phase.id) + 1}<small>/4</small></div><div className="phase-copy"><span>{targetReached ? 'Journey complete' : `Current phase · ${stylePlan.label}`}</span><h3>{targetReached ? 'Target reached' : phase.label}</h3><p>{targetReached ? 'Your recorded net profit has reached this target. Review your limits before setting another journey.' : phase.action}</p></div><div className="phase-stake"><span>{targetReached ? 'Suggested next unit' : 'Suggested next stake'}</span><strong>{money(Math.round(suggestedStake * 100))}</strong><small>{targetReached ? 'No stake is suggested for a completed goal.' : typicalHistoryStake == null ? `Strategy-based · ${stakeRate}% unit, capped at 2%` : `History-based · median of ${recentSettledStakes.length} recent settled tickets, scaled to bankroll`}</small></div></div>
      <div className="journey-stage-list">{journeyStages.map((stage, index) => <div key={stage.id} className={`journey-stage ${phase.id === stage.id ? 'current' : progress >= stage.to ? 'complete' : ''}`}><span className="stage-number">{progress >= stage.to ? '✓' : String(index + 1).padStart(2, '0')}</span><div><strong>{stage.from}%–{stage.to}% · {stage.label}</strong><span>{stage.method} · {stylePlan[stage.id]}% unit</span></div>{stage.id === 'compound' && <small>Switches on at 50%</small>}</div>)}</div>
      <div className="journey-math"><div><span>Required compounded pace</span><strong>{(requiredDailyGrowth * 100).toFixed(2)}% / day</strong></div><div><span>Target bankroll multiple</span><strong>{finalMultiple.toFixed(2)}×</strong></div><div><span>Remaining target</span><strong>{money(Math.round(remainingProfit * 100))}</strong></div></div>
      {requiredDailyGrowth > .1 && <p className="accounting-warning journey-risk">This target needs extreme daily compounding. The figure is mathematical pace—not a forecast. Consider a longer timeframe or smaller target; do not raise stakes to chase it.</p>}
      {!setupRequired && targetProfit / Math.max(1, startingCapital) >= 100 && <p className="journey-caution">A 100×+ profit goal is highly speculative. No staking pattern can make that outcome dependable.</p>}
      <details className="journey-edit"><summary>Change capital, target, timeframe or pace</summary><form className="journey-form" onSubmit={submit}><div className="journey-inputs"><label>Starting capital (₦)<input type="number" min="1" step="0.01" value={capital} onChange={event => setCapital(event.target.value)} required/></label><label>Profit target (₦)<input type="number" min="1" step="0.01" value={target} onChange={event => setTarget(event.target.value)} required/></label><label>Timeframe (days)<input type="number" min="1" max="365" value={days} onChange={event => setDays(event.target.value)} required/></label></div><div className="journey-style-switch">{Object.entries(journeyStyles).map(([key, item]) => <button type="button" key={key} aria-pressed={style === key} onClick={() => setStyle(key)}>{item.label}</button>)}</div><button className="primary-button" disabled={busy}>Update journey</button></form></details>
    </>}
    <Feedback feedback={feedback} section="journey"/>
  </section>;
}

function Totals({ data }) {
  const { lifetime, monthly, settings, goal, balance, limits } = data;
  return <>
    <dl className="accounting-totals">
      <div><dt>Available balance</dt><dd>{money(balance)}</dd></div>
      <div><dt>Lifetime net profit / loss</dt><dd>{money(lifetime.net)}</dd></div>
      <div><dt>Pending stake</dt><dd>{money(lifetime.pendingStake)}</dd></div>
      <div><dt>Lifetime settled ROI</dt><dd>{lifetime.roi == null ? '—' : `${lifetime.roi.toFixed(1)}%`}</dd></div>
    </dl>
    <section className="accounting-panel accounting-limits" aria-labelledby="accounting-limits">
      <h2 id="accounting-limits">Monthly limits and profit target</h2>
      <dl>
        <div><dt>Stake this month</dt><dd>{money(monthly.stakeUsed)}{settings.monthlyStakeBudget > 0 && ` / ${money(settings.monthlyStakeBudget)}`}</dd></div>
        <div><dt>Net loss this month</dt><dd>{money(Math.max(0, -monthly.net))}{settings.monthlyLossLimit > 0 && ` / ${money(settings.monthlyLossLimit)}`}</dd></div>
        {settings.targetProfit > 0 && <div><dt>Net profit in target period</dt><dd>{money(goal.net)} / {money(settings.targetProfit)}</dd></div>}
      </dl>
      {limits.stakeBudgetReached && <p className="accounting-warning">Monthly stake budget reached.</p>}
      {limits.lossLimitReached && <p className="accounting-warning">Monthly net loss limit reached.</p>}
      {settings.targetProfit > 0 && <p className="accounting-hint">
        {settings.goalStart} {settings.goalEnd ? `to ${settings.goalEnd}` : 'onward'} · {goal.net >= settings.targetProfit ? 'Target reached' : data.goalExpired ? 'Target period ended' : 'Target in progress'}
      </p>}
    </section>
  </>;
}

function Feedback({ feedback, section }) {
  if (feedback?.section !== section) return null;
  return <p className={feedback.error ? 'accounting-warning' : 'accounting-success'} role={feedback.error ? 'alert' : 'status'}>{feedback.message}</p>;
}

export default function Accounting({ accountId }) {
  const [data, setData] = useState(null);
  const [query, setQuery] = useState(initialQuery);
  const [reload, setReload] = useState(0);
  const [readError, setReadError] = useState('');
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState(null);
  const [ticket, setTicket] = useState(newTicket);
  const [deleteId, setDeleteId] = useState(null);
  const ticketDate = useRef(null);
  const currentData = useRef(null);

  useEffect(() => {
    const controller = new AbortController();
    const queryString = new URLSearchParams(query);
    setLoading(true);
    setReadError('');
    request(accountId, '?' + queryString, { signal: controller.signal }).then(result => {
      if (controller.signal.aborted) return;
      if (result.offset > 0 && !result.entries.length) {
        const offset = Math.floor(Math.max(0, result.totalRecords - 1) / pageSize) * pageSize;
        setQuery(previous => ({ ...previous, offset }));
        return;
      }
      setData(result);
    }).catch(error => {
      if (!controller.signal.aborted) setReadError(error.message);
    }).finally(() => {
      if (!controller.signal.aborted) setLoading(false);
    });
    return () => controller.abort();
  }, [accountId, query, reload]);

  useEffect(() => { currentData.current = data; }, [data]);
  useEffect(() => {
    const timer = setInterval(async () => {
      const pending = currentData.current?.entries.filter(entry => entry.autoTracked && entry.status === 'pending') || [];
      if (!pending.length) return;
      const results = await Promise.allSettled(pending.map(entry => request(accountId, `/entries/${entry.id}/check`, { method: 'POST' })));
      if (results.some(result => result.status === 'fulfilled')) refresh();
    }, 120000);
    return () => clearInterval(timer);
  }, [accountId]);

  const refresh = () => setReload(previous => previous + 1);
  const changeTicket = (key, value) => setTicket(previous => ({ ...previous, [key]: value }));
  const changeQuery = event => {
    event.preventDefault();
    const values = new FormData(event.currentTarget);
    setDeleteId(null);
    setQuery({ from: values.get('from'), to: values.get('to'), sort: values.get('sort'), offset: 0 });
  };
  const movePage = offset => {
    setDeleteId(null);
    setQuery(previous => ({ ...previous, offset }));
  };
  async function save(section, path, options, message, onSuccess) {
    setBusy(true);
    setFeedback(null);
    try {
      await request(accountId, path, options);
      onSuccess?.();
      setFeedback({ section, message });
      refresh();
    } catch (error) {
      setFeedback({ section, error: true, message: error.message });
    } finally {
      setBusy(false);
    }
  }
  function submitTicket(event) {
    event.preventDefault();
    const editing = ticket.revision !== undefined;
    const payout = ticket.status === 'won' ? ticket.payout : ticket.status === 'void' ? ticket.stake : '0';
    save('ticket', editing ? `/entries/${ticket.id}` : '/entries', {
      method: editing ? 'PUT' : 'POST', body: { ...ticket, payout },
    }, editing ? 'Ticket updated.' : 'Ticket recorded.', () => setTicket(newTicket()));
  }
  async function trackBookingCode() {
    setBusy(true);
    setFeedback(null);
    try {
      const result = await request(accountId, '/entries/from-code', { method: 'POST', body: {
        id: ticket.id, date: ticket.date, bookingCode: ticket.bookingCode, stake: ticket.stake, note: ticket.note,
      } });
      setTicket(newTicket());
      setFeedback({ section: 'ticket', message: result.ticket.status === 'pending'
        ? 'Games saved to the database. Results are pending and will be checked automatically while this page is open.'
        : `Ticket checked and saved as ${result.ticket.status}.` });
      refresh();
    } catch (error) {
      setFeedback({ section: 'ticket', error: true, message: error.message });
    } finally { setBusy(false); }
  }
  async function checkBooking(entry, automatic = false) {
    try {
      const result = await request(accountId, `/entries/${entry.id}/check`, { method: 'POST' });
      if (!automatic) setFeedback({ section: 'history', message: result.ticket.status === 'pending'
        ? result.settlementNote || 'Ticket is still awaiting a verifiable result.'
        : `SportyBet ticket checked: ${result.ticket.status}.` });
      return result.ticket;
    } catch (error) {
      if (!automatic) setFeedback({ section: 'history', error: true, message: error.message });
      return null;
    }
  }
  async function checkBookingNow(entry) {
    setBusy(true);
    const result = await checkBooking(entry);
    if (result) refresh();
    setBusy(false);
  }
  function editTicket(entry) {
    setFeedback(null);
    setDeleteId(null);
    setTicket({ ...entry, stake: amount(entry.stake), payout: amount(entry.payout) });
    ticketDate.current?.focus();
  }
  function deleteTicket(entry) {
    save('history', `/entries/${entry.id}`, {
      method: 'DELETE', body: { revision: entry.revision },
    }, 'Ticket deleted.', () => {
      setDeleteId(null);
      if (ticket.id === entry.id) setTicket(newTicket());
    });
  }

  return <div className="accounting">
    <header className="accounting-header">
      <div><h1>Accounting</h1><p>Track stakes, payouts and available balance in naira.</p></div>
      <button className="outline-button" onClick={refresh} disabled={loading || busy}>Refresh</button>
    </header>
    {loading && <p className="accounting-hint" role="status">{data ? 'Refreshing accounting…' : 'Loading accounting…'}</p>}
    {readError && <p className="accounting-warning" role="alert">{readError}</p>}
    {data && <>
      <GoalJourney data={data} busy={busy} feedback={feedback}
        onBuild={fields => save('journey', '/settings', { method: 'PUT', body: fields }, 'Your goal journey is saved.')}/>
      <details className="accounting-secondary"><summary>Bankroll overview &amp; monthly guardrails</summary><div className="accounting-secondary-content"><Totals data={data}/></div></details>
      <details className="accounting-secondary"><summary>{ticket.revision ? 'Edit ticket' : 'Record a ticket'}</summary><section className="accounting-panel" aria-labelledby="accounting-ticket">
        <h2 id="accounting-ticket">{ticket.revision ? 'Edit ticket' : 'Record a ticket'}</h2>
        <p className="accounting-panel-intro">Enter your SportyBet booking code to save its games and track results. Stake and any verified gross payout are saved to your accounting database.</p>
        <form onSubmit={submitTicket}>
          <fieldset disabled={busy}>
            <div className="accounting-fields">
              <label>Ticket date<input ref={ticketDate} type="date" max={today()} value={ticket.date} onChange={event => changeTicket('date', event.target.value)} required/></label>
              <label>SportyBet booking code<input autoCapitalize="characters" maxLength={24} value={ticket.bookingCode || ''} onChange={event => changeTicket('bookingCode', event.target.value.toUpperCase())} placeholder="Enter code"/></label>
              <label>Status<select value={ticket.status} onChange={event => changeTicket('status', event.target.value)}>
                {Object.entries(statuses).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
              </select></label>
              <AmountField label="Stake (₦)" value={ticket.stake} onChange={value => changeTicket('stake', value)} positive/>
              {ticket.status === 'won' && <AmountField label="Gross payout (₦)" value={ticket.payout} onChange={value => changeTicket('payout', value)} positive/>}
            </div>
            {ticket.status === 'won' && <p className="accounting-hint">Gross payout includes the original stake. For code-tracked tickets, enter the exact payout shown in SportyBet if it was not provided automatically.</p>}
            {ticket.status === 'void' && <p className="accounting-hint">A void ticket refunds its full stake.</p>}
            {data.settings.maxStake > 0 && Math.round(Number(ticket.stake) * 100) > data.settings.maxStake &&
              <p className="accounting-warning">This stake exceeds your {money(data.settings.maxStake)} ticket limit.</p>}
            <label>Note <span className="accounting-hint">(optional)</span>
              <textarea value={ticket.note} rows="2" maxLength={300} onChange={event => changeTicket('note', event.target.value)}/>
            </label>
            <div className="accounting-actions">
              {ticket.bookingCode && !ticket.revision && <button className="primary-button" type="button" disabled={busy || !ticket.stake} onClick={trackBookingCode}>Check code & save games</button>}
              {(!ticket.bookingCode || ticket.revision) && <button className="outline-button">{ticket.revision ? 'Save changes' : 'Record manually'}</button>}
              {ticket.revision && <button className="outline-button" type="button" onClick={() => { setTicket(newTicket()); setFeedback(null); }}>Cancel edit</button>}
            </div>
          </fieldset>
        </form>
        <Feedback feedback={feedback} section="ticket"/>
      </section></details>

      <details className="accounting-secondary"><summary>Ticket history · {data.totalRecords}</summary><section className="accounting-panel" aria-labelledby="accounting-history">
        <h2 id="accounting-history">Ticket history</h2>
        <p className="accounting-panel-intro">Review outcomes, check your totals, and correct or remove a record when needed.</p>
        <form onSubmit={changeQuery}>
          <fieldset className="accounting-fields" disabled={busy || loading}>
            <label>From<input type="date" name="from"/></label>
            <label>To<input type="date" name="to"/></label>
            <label>Sort<select name="sort"><option value="desc">Newest first</option><option value="asc">Oldest first</option></select></label>
            <button className="outline-button">Apply filters</button>
          </fieldset>
        </form>
        <Feedback feedback={feedback} section="history"/>
        <p className="accounting-history-summary"><strong>{data.totalRecords} {data.totalRecords === 1 ? 'ticket' : 'tickets'}</strong><span>Staked <b>{money(data.summary.staked)}</b></span><span>Returned <b>{money(data.summary.returned)}</b></span><span>Net <b>{money(data.summary.net)}</b></span></p>
        {!data.entries.length ? <p>No tickets match this date range.</p> : <div className="accounting-table-scroll">
          <table className="accounting-table">
            <caption className="accounting-sr-only">Your recorded betting tickets</caption>
            <thead><tr>{['Date', 'Status', 'Stake', 'Payout', 'Booked games', 'Note', 'Actions'].map(label => <th key={label} scope="col">{label}</th>)}</tr></thead>
            <tbody>{data.entries.map(entry => <tr key={entry.id}>
              <td>{entry.date}</td><td><span className={`ticket-status status-${entry.status}`}>{statuses[entry.status]}</span></td><td>{money(entry.stake)}</td>
              <td>{entry.status === 'pending' ? '—' : money(entry.payout)}{entry.status === 'won' && entry.autoTracked && <small className="payout-net">Net {money(entry.payout - entry.stake)}</small>}</td>
              <td>{entry.legs?.length ? <details className="booked-games"><summary>{entry.legs.length} {entry.legs.length === 1 ? 'game' : 'games'}</summary><ul>{entry.legs.map((leg, index) => <li key={`${leg.eventId}-${index}`}><strong>{leg.home} v {leg.away}</strong><span>{leg.selection} · {leg.odds ? `@ ${leg.odds}` : leg.market}</span><small>{leg.eventScore ? `Score ${leg.eventScore} · ` : ''}{leg.status}</small></li>)}</ul></details> : '—'}</td>
              <td>{entry.note || (entry.bookingCode ? `Code ${entry.bookingCode}` : '—')}{entry.settlementNote && <small className="settlement-note">{entry.settlementNote}</small>}</td>
              <td><div className="accounting-actions">
                {deleteId === entry.id ? <>
                  <button className="outline-button accounting-danger" disabled={busy} onClick={() => deleteTicket(entry)}>Confirm delete</button>
                  <button className="outline-button" disabled={busy} onClick={() => setDeleteId(null)}>Cancel</button>
                </> : <>
                  {entry.autoTracked && entry.status === 'pending' && <button className="outline-button" disabled={busy || loading} onClick={() => checkBookingNow(entry)}>Check now</button>}
                  <button className="outline-button" disabled={busy || loading} onClick={() => editTicket(entry)}>Edit</button>
                  <button className="outline-button accounting-danger" disabled={busy || loading} onClick={() => { setDeleteId(entry.id); setFeedback(null); }}>Delete</button>
                </>}
              </div></td>
            </tr>)}</tbody>
          </table>
        </div>}
        {data.totalRecords > pageSize && <nav className="accounting-actions accounting-pagination" aria-label="Ticket history pages">
          <button className="outline-button" disabled={busy || loading || data.offset === 0} onClick={() => movePage(data.offset - pageSize)}>Previous</button>
          <span>{data.offset + 1}–{data.offset + data.entries.length} of {data.totalRecords}</span>
          <button className="outline-button" disabled={busy || loading || data.offset + pageSize >= data.totalRecords} onClick={() => movePage(data.offset + pageSize)}>Next</button>
        </nav>}
      </section></details>

      <details className="accounting-secondary"><summary>Bankroll limits &amp; settings</summary><section className="accounting-panel" aria-labelledby="accounting-settings">
        <h2 id="accounting-settings">Accounting settings</h2>
        <p className="accounting-panel-intro">Set your bankroll and personal guardrails. Limits help you track boundaries; they do not block wagers on a sportsbook.</p>
        <SettingsForm settings={data.settings} key={JSON.stringify(data.settings)} busy={busy}
          onSave={fields => save('settings', '/settings', { method: 'PUT', body: { ...data.settings, ...fields } }, 'Settings saved.')}/>
        <Feedback feedback={feedback} section="settings"/>
      </section></details>
    </>}
  </div>;
}
