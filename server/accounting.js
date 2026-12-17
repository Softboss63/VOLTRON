import express from 'express';
import { automationRouter, createBot } from './automation.js';
import { today, validDate } from './live-feed.js';

const decode = p => typeof p === 'string' ? JSON.parse(p) : p;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
function fail(status, message) {
  const error = new Error(message);
  error.status = status;
  throw error;
}
const bad = message => fail(400, message);
export function money(value, label = 'Amount') {
  if (!/^\d{1,9}(?:\.\d{1,2})?$/.test(String(value))) bad(`${label} must be a nonnegative amount with at most two decimal places.`);
  const [whole, fraction = ''] = String(value).split('.');
  return Number(whole) * 100 + Number(fraction.padEnd(2, '0'));
}
export function validateTicket(input = {}) {
  if (!uuid.test(input.id || '')) bad('Invalid ticket ID.');
  if (!validDate(input.date) || input.date > today()) bad('Ticket date must be a valid date no later than today.');
  if (!['won', 'lost', 'pending', 'void'].includes(input.status)) bad('Choose won, lost, pending or void.');
  const stake = money(input.stake, 'Stake');
  if (!stake) bad('Stake must be greater than zero.');
  const payout = money(input.payout ?? '0', 'Gross payout');
  if (input.status === 'won' && payout <= stake) bad('A won ticket must return more than its stake. Use void for a full refund.');
  if (['lost', 'pending'].includes(input.status) && payout !== 0) bad('Lost and pending tickets must have zero payout.');
  if (input.status === 'void' && payout !== stake) bad('A void ticket must refund its stake.');
  const note = String(input.note || '').trim();
  if (note.length > 300) bad('Ticket notes must be 300 characters or fewer.');
  const bookingCode = String(input.bookingCode || '').trim().toUpperCase();
  if (bookingCode && !/^[A-Z0-9]{4,24}$/.test(bookingCode)) bad('Enter a valid SportyBet booking code.');
  const legs = Array.isArray(input.legs) ? input.legs.slice(0, 50).map(leg => ({
    eventId: String(leg.eventId || '').slice(0, 100), sport: ['soccer', 'basketball'].includes(leg.sport) ? leg.sport : 'soccer',
    league: String(leg.league || 'Other').slice(0, 120), home: String(leg.home || '').slice(0, 120),
    away: String(leg.away || '').slice(0, 120), kickoff: validDate(String(leg.kickoff || '').slice(0, 10)) ? leg.kickoff : null,
    marketId: String(leg.marketId || '').slice(0, 20), market: String(leg.market || '').slice(0, 120),
    specifier: String(leg.specifier || '').slice(0, 80), outcomeId: String(leg.outcomeId || '').slice(0, 30),
    selection: String(leg.selection || '').slice(0, 120), odds: Number.isFinite(Number(leg.odds)) ? Number(leg.odds) : null,
    eventStatus: String(leg.eventStatus || '').slice(0, 40), marketStatus: Number.isFinite(Number(leg.marketStatus)) ? Number(leg.marketStatus) : null,
    outcomeStatus: String(leg.outcomeStatus || '').slice(0, 40), eventScore: String(leg.eventScore || '').slice(0, 20),
    status: ['won', 'lost', 'void', 'pending'].includes(leg.status) ? leg.status : 'pending',
    checkedAt: leg.checkedAt || null, checkNote: String(leg.checkNote || '').slice(0, 240),
  })) : [];
  if (Array.isArray(input.legs) && input.legs.length > 50) bad('Tickets may contain at most 50 games.');
  return { id: input.id, date: input.date, status: input.status, stake, payout, note,
    ...(bookingCode ? { bookingCode, legs, combinedOdds: Number.isFinite(Number(input.combinedOdds)) ? Number(input.combinedOdds) : null,
      autoTracked: true, checkedAt: input.checkedAt || null, settlementSource: String(input.settlementSource || '').slice(0, 100),
      settlementNote: String(input.settlementNote || '').slice(0, 300) } : {}) };
}
export function validateSettings(input = {}) {
  const result = { currency: 'NGN' };
  for (const key of ['openingBalance', 'maxStake', 'monthlyStakeBudget', 'monthlyLossLimit', 'targetProfit']) result[key] = money(input[key] || '0', key);
  result.goalStyle = ['steady', 'balanced', 'growth'].includes(input.goalStyle) ? input.goalStyle : 'balanced';
  result.goalStart = input.goalStart || today(); result.goalEnd = input.goalEnd || null;
  if (!validDate(result.goalStart) || (result.goalEnd && (!validDate(result.goalEnd) || result.goalEnd < result.goalStart))) bad('Choose a valid target period; end date cannot precede start date.');
  return result;
}
export function summarizeTickets(entries) {
  const s = { tickets: entries.length, won: 0, lost: 0, pending: 0, void: 0, staked: 0, returned: 0, winnings: 0, losses: 0, net: 0, pendingStake: 0, settledStake: 0, roi: null };
  for (const e of entries) {
    s[e.status]++; s.staked += e.stake;
    if (e.status === 'pending') { s.pendingStake += e.stake; continue; }
    s.returned += e.payout;
    if (e.status === 'won') s.winnings += e.payout - e.stake;
    if (e.status === 'lost') s.losses += e.stake;
    if (['won', 'lost'].includes(e.status)) s.settledStake += e.stake;
  }
  s.net = s.winnings - s.losses;
  s.roi = s.settledStake ? s.net / s.settledStake * 100 : null;
  return s;
}

export function createAccountingOverview(pool) {
  async function settings(account) {
    const [rows] = await pool.execute('SELECT payload FROM accounting_settings WHERE account_id = ?', [account]);
    return rows[0] ? decode(rows[0].payload) : validateSettings({});
  }
  async function overview(account) {
    const [rows] = await pool.execute('SELECT payload, revision FROM accounting_entries WHERE account_id = ? AND deleted_at IS NULL ORDER BY ticket_date, created_at, id', [account]);
    const all = rows.map(r => ({ ...decode(r.payload), revision: r.revision }));
    const recentSettledStakes = [...all].filter(entry => ['won', 'lost'].includes(entry.status)).reverse().slice(0, 10).map(entry => entry.stake);
    const config = await settings(account), lifetime = summarizeTickets(all);
    const monthlyEntries = all.filter(e => e.date.slice(0, 7) === today().slice(0, 7));
    const monthly = summarizeTickets(monthlyEntries);
    const goal = summarizeTickets(all.filter(e => e.date >= config.goalStart && (!config.goalEnd || e.date <= config.goalEnd)));
    const monthlyStakeUsed = monthlyEntries.filter(e => e.status !== 'void').reduce((sum, e) => sum + e.stake, 0);
    return { all, recentSettledStakes, lifetime, settings: config,
      balance: config.openingBalance + lifetime.net - lifetime.pendingStake, monthly: { ...monthly, stakeUsed: monthlyStakeUsed }, goal,
      goalPending: config.goalStart > today(), goalExpired: Boolean(config.goalEnd && config.goalEnd < today()),
      limits: { stakeBudgetReached: config.monthlyStakeBudget > 0 && monthlyStakeUsed >= config.monthlyStakeBudget,
        lossLimitReached: config.monthlyLossLimit > 0 && -monthly.net >= config.monthlyLossLimit } };
  }
  return { settings, overview };
}

export function accountingRouter(pool, { booking } = {}) {
  const router = express.Router();
  const wrap = fn => (req, res, next) => Promise.resolve(fn(req, res)).catch(next);
  router.use((req, res, next) => { req.account = req.user?.id; if (!uuid.test(req.account || '')) return res.status(401).json({ error: 'Sign in to access accounting.' }); next(); });
  const { settings, overview } = createAccountingOverview(pool);
  if (booking) router.use('/automation', automationRouter({ pool, booking, overview, telegram: createBot(pool) }));
  router.get('/', wrap(async (req, res) => {
    const from = req.query.from || '', to = req.query.to || '';
    if ((from && !validDate(from)) || (to && !validDate(to)) || (from && to && from > to)) bad('Invalid date range.');
    if (req.query.sort && !['asc', 'desc'].includes(req.query.sort)) bad('Invalid sort order.');
    const offset = Number(req.query.offset || 0);
    if (!Number.isSafeInteger(offset) || offset < 0) bad('Invalid history page.');
    const { all, ...stats } = await overview(req.account);
    const filtered = all.filter(e => (!from || e.date >= from) && (!to || e.date <= to));
    const ordered = req.query.sort === 'asc' ? filtered : [...filtered].reverse();
    res.json({ entries: ordered.slice(offset, offset + 100), totalRecords: filtered.length, offset, summary: summarizeTickets(filtered), ...stats });
  }));
  router.put('/settings', wrap(async (req, res) => {
    const config = validateSettings(req.body);
    await pool.execute('INSERT INTO accounting_settings (account_id, payload) VALUES (?, ?) ON DUPLICATE KEY UPDATE payload = VALUES(payload)', [req.account, JSON.stringify(config)]);
    res.json({ settings: config });
  }));
  router.post('/entries/from-code', wrap(async (req, res) => {
    if (!booking) fail(503, 'SportyBet code checking is not configured.');
    const stake = money(req.body?.stake, 'Stake');
    if (!stake) bad('Stake must be greater than zero.');
    const details = await booking.check(req.body?.bookingCode, stake);
    const rows = await pool.execute('SELECT payload FROM accounting_entries WHERE account_id = ? AND deleted_at IS NULL', [req.account]);
    if (rows[0].some(row => decode(row.payload).bookingCode === details.code)) fail(409, 'This booking code is already saved in your ticket history.');
    const payout = details.status === 'won' ? details.payout : details.status === 'void' ? stake : 0;
    const body = { id: req.body?.id, date: req.body?.date, status: details.status, stake: (stake / 100).toFixed(2),
      payout: (payout / 100).toFixed(2), note: req.body?.note || '', bookingCode: details.code, legs: details.legs,
      combinedOdds: details.combinedOdds, checkedAt: details.checkedAt, settlementSource: details.settlementSource,
      settlementNote: details.settlementNote };
    const result = await mutate({ ...req, body }, 'create');
    res.status(201).json({ ticket: result.ticket, settlementNote: details.settlementNote });
  }));
  router.post('/entries/:id/check', wrap(async (req, res) => {
    if (!booking) fail(503, 'SportyBet code checking is not configured.');
    const [rows] = await pool.execute('SELECT payload, revision, deleted_at FROM accounting_entries WHERE id = ? AND account_id = ?', [req.params.id, req.account]);
    if (!rows[0] || rows[0].deleted_at) fail(404, 'Ticket not found.');
    const current = { ...decode(rows[0].payload), revision: rows[0].revision };
    if (!current.bookingCode) fail(422, 'This ticket has no SportyBet booking code to check.');
    const details = await booking.check(current.bookingCode, current.stake);
    const payout = details.status === 'won' ? details.payout : details.status === 'void' ? current.stake : 0;
    const body = { ...current, date: current.date, status: details.status, stake: (current.stake / 100).toFixed(2),
      payout: (payout / 100).toFixed(2), bookingCode: details.code, legs: details.legs, combinedOdds: details.combinedOdds,
      checkedAt: details.checkedAt, settlementSource: details.settlementSource, settlementNote: details.settlementNote };
    const result = await mutate({ ...req, body }, 'update');
    res.json({ ticket: result.ticket, settlementNote: details.settlementNote });
  }));
  async function mutate(req, operation) {
    const id = operation === 'create' ? req.body?.id : req.params.id;
    if (!uuid.test(id || '')) bad('Invalid ticket ID.');
    const ticket = operation === 'delete' ? null : validateTicket({ ...req.body, id });
    const connection = await pool.getConnection();
    try {
      await connection.beginTransaction();
      const findTicket = async () => {
        const [rows] = await connection.execute('SELECT payload, revision, deleted_at FROM accounting_entries WHERE id = ? AND account_id = ? FOR UPDATE', [id, req.account]);
        return rows[0];
      };
      let existing;
      if (operation === 'create') {
        try {
          await connection.execute('INSERT INTO accounting_entries (id, account_id, ticket_date, payload) VALUES (?, ?, ?, ?)', [id, req.account, ticket.date, JSON.stringify(ticket)]);
        } catch (error) {
          if (error.code !== 'ER_DUP_ENTRY') throw error;
          existing = await findTicket();
          const before = existing && decode(existing.payload);
          if (!existing || existing.deleted_at || !Object.keys(ticket).every(key => before[key] === ticket[key])) {
            fail(409, 'This ticket ID already exists. Refresh the history.');
          }
          await connection.commit();
          return { ticket: { ...ticket, revision: existing.revision } };
        }
      } else {
        existing = await findTicket();
        if (!existing || existing.deleted_at) fail(404, 'Ticket not found.');
        if (req.body?.revision !== existing.revision) fail(409, 'This ticket changed in another view. Refresh before editing.');
        if (operation === 'update') {
          await connection.execute('UPDATE accounting_entries SET ticket_date = ?, payload = ?, revision = revision + 1 WHERE id = ? AND account_id = ?', [ticket.date, JSON.stringify(ticket), id, req.account]);
        } else {
          await connection.execute('UPDATE accounting_entries SET deleted_at = UTC_TIMESTAMP(), revision = revision + 1 WHERE id = ? AND account_id = ?', [id, req.account]);
        }
      }
      await connection.execute('INSERT INTO accounting_audit (account_id, entry_id, action, payload) VALUES (?, ?, ?, ?)', [req.account, id, operation, JSON.stringify({ before: existing ? decode(existing.payload) : null, after: ticket })]);
      await connection.commit(); return { ticket: ticket ? { ...ticket, revision: existing ? existing.revision + 1 : 1 } : null };
    } catch (e) { await connection.rollback(); throw e; } finally { connection.release(); }
  }
  router.post('/entries', wrap(async (req, res) => res.status(201).json(await mutate(req, 'create'))));
  router.put('/entries/:id', wrap(async (req, res) => res.json(await mutate(req, 'update'))));
  router.delete('/entries/:id', wrap(async (req, res) => res.json(await mutate(req, 'delete'))));
  if (booking) {
    const checkPendingBookings = async () => {
      const [rows] = await pool.execute('SELECT id, account_id, payload, revision FROM accounting_entries WHERE deleted_at IS NULL ORDER BY created_at');
      const pending = rows.filter(row => {
        const entry = decode(row.payload);
        return entry.autoTracked && entry.status === 'pending' && entry.bookingCode;
      }).slice(0, 20);
      for (const row of pending) {
        try {
          const current = decode(row.payload);
          const details = await booking.check(current.bookingCode, current.stake);
          const payout = details.status === 'won' ? details.payout : details.status === 'void' ? current.stake : 0;
          await mutate({ account: row.account_id, params: { id: row.id }, body: {
            ...current, revision: row.revision, date: current.date, status: details.status,
            stake: (current.stake / 100).toFixed(2), payout: (payout / 100).toFixed(2),
            bookingCode: details.code, legs: details.legs, combinedOdds: details.combinedOdds,
            checkedAt: details.checkedAt, settlementSource: details.settlementSource,
            settlementNote: details.settlementNote,
          } }, 'update');
        } catch (error) { console.error(`Automatic booking check ${row.id}:`, error.message); }
      }
    };
    const timer = setInterval(() => checkPendingBookings().catch(error => console.error('Automatic booking checks:', error.message)), 120000);
    timer.unref();
  }
  return router;
}
