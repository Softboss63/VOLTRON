import express from 'express';
import { today } from './live-feed.js';
import { createPredictionStore } from './prediction-store.js';
import { rankLegs, selectLegs, marketOption, verifyAcca, messageFor } from './auto-picks.js';
import { suggestedUnit } from '../src/stake.js';

const decode = value => typeof value === 'string' ? JSON.parse(value) : value;
const wrap = fn => (req, res, next) => fn(req, res).catch(next);
const kinds = ['prematch', 'live'];

async function history(db, account) {
  const [rows] = await db.execute(`SELECT DATE_FORMAT(day, '%Y-%m-%d') AS day, kind, code, stake, selection,
    created_at, expires_at FROM automation_bookings WHERE account_id = ? ORDER BY created_at DESC LIMIT 100`, [account]);
  return rows.map(row => {
    const raw = decode(row.selection);
    // Normalise: old rows stored a single object, new rows store an array.
    const selections = Array.isArray(raw) ? raw : [raw];
    const item = { ...row, selections };
    return { ...item, message: messageFor(item) };
  });
}

export function nextStake(stats, previous) {
  // Suggestions are not tickets. Count today's unrecorded amounts conservatively without debiting the ledger.
  const recorded = new Set(stats.all.map(ticket => ticket.bookingCode));
  const reserved = previous.filter(b => !recorded.has(b.code)).reduce((sum, b) => sum + Number(b.stake), 0);
  const cents = suggestedUnit(stats, reserved);
  return cents >= 1000 ? cents : 0;
}

export async function runAccount({ db, booking, overview, predictions }, { account_id: account, revision }) {
  const day = today();
  const previous = (await history(db, account)).filter(item => item.day === day);
  const active = async () => {
    const [rows] = await db.execute('SELECT 1 FROM automation_settings WHERE account_id=? AND revision=? AND enabled=1', [account, revision]);
    return rows.length > 0 && today() === day;
  };
  const notes = [];
  for (const kind of kinds) {
    if (!await active()) return;
    if (!nextStake(await overview(account), previous)) {
      notes.push('Check the active goal, available funds and limits. No eligible stake.');
      break;
    }
    try {
      const board = kind === 'live' ? await booking.live() : await booking.daily(day);
      // Collect all fixtures and options already used in today's tickets.
      const bookedFixtures = new Set(previous.flatMap(b => {
        const legs = Array.isArray(b.selections) ? b.selections : [b.selection].filter(Boolean);
        return legs.map(s => s.fixtureId);
      }));
      const bookedOptions = new Set(previous.flatMap(b => {
        const legs = Array.isArray(b.selections) ? b.selections : [b.selection].filter(Boolean);
        return legs.map(s => marketOption(s.id));
      }));
      const ranked = rankLegs(board, await predictions.list(day), kind);
      // Quick check: enough unique fixtures available before hitting SportyBet.
      const candidates = selectLegs(ranked, bookedFixtures, bookedOptions);
      if (!candidates.length) { notes.push(kind + ': fewer than 5 qualifying fixtures available.'); continue; }
      const result = await verifyAcca(ranked, booking, active, bookedFixtures, bookedOptions);
      if (!result) { notes.push(kind + ': could not verify a 5-leg acca this scan.'); continue; }
      const stake = nextStake(await overview(account), previous);
      if (!stake || result.expires <= Date.now() || today() !== day) continue;
      const [insert] = await db.execute(`INSERT INTO automation_bookings
        (account_id, day, kind, code, stake, selection, created_at, expires_at)
        SELECT account_id, ?, ?, ?, ?, ?, UTC_TIMESTAMP(3), ? FROM automation_settings
        WHERE account_id=? AND revision=? AND enabled=1`,
        [day, kind, result.code, stake, JSON.stringify(result.selections), new Date(result.expires), account, revision]);
      if (!insert.affectedRows) return;
      previous.push({ ...result, stake, kind });
    } catch (error) {
      console.warn('Booking scan failed:', kind, error.code || error.status || 'internal');
      notes.push(kind + ': scan unavailable. Retrying.');
    }
  }
  const booked = previous.length;
  await db.execute('UPDATE automation_settings SET checked_at=UTC_TIMESTAMP(3), status=? WHERE account_id=? AND revision=?',
    [notes.join(' ') || (booked ? `${booked} acca${booked > 1 ? 's' : ''} today. Scanning for more.` : 'Scanning for 5-leg qualifying picks.'), account, revision]);
}

export function automationRouter({ pool, booking, overview, scheduled = process.env.VERCEL !== '1' }) {
  const router = express.Router();
  const predictions = createPredictionStore(pool);
  let running = false;
  async function tick() {
    if (running) return;
    running = true;
    let db;
    try {
      db = await pool.getConnection();
      const [[lock]] = await db.query("SELECT GET_LOCK('voltron.booking.scan', 0) AS acquired");
      if (!lock.acquired) return;
      try {
        const [accounts] = await db.execute(`SELECT account_id, revision FROM automation_settings
          WHERE enabled=1 AND (checked_at IS NULL OR checked_at < UTC_TIMESTAMP() - INTERVAL 55 SECOND)
          ORDER BY checked_at LIMIT 25`);
        for (const item of accounts) {
          try { await runAccount({ db, booking, predictions, overview }, item); }
          catch (error) { console.warn('Automation unavailable:', error.code || 'internal'); }
        }
      } finally { await db.query("SELECT RELEASE_LOCK('voltron.booking.scan')"); }
    } catch (error) { console.warn('Booking worker unavailable:', error.code || 'internal'); }
    finally { db?.release(); running = false; }
  }
  if (scheduled) {
    setInterval(tick, 60000).unref();
    void tick();
  }

  async function read(account) {
    const [[settings]] = await pool.execute('SELECT phone, enabled, status, checked_at FROM automation_settings WHERE account_id=?', [account]);
    return { phone: settings?.phone || '', enabled: Boolean(settings?.enabled), scheduled,
      status: settings?.status, checkedAt: settings?.checked_at, bookings: await history(pool, account) };
  }

  router.get('/', wrap(async (req, res) => res.json(await read(req.account))));
  router.get('/ticket/:code', wrap(async (req, res) => {
    const code = String(req.params.code || '').trim().toUpperCase();
    if (!/^[A-Z0-9]{4,24}$/.test(code)) return res.status(400).json({ error: 'Invalid booking code.' });
    // Verify the code belongs to this account before fetching from SportyBet.
    const [rows] = await pool.execute(
      'SELECT 1 FROM automation_bookings WHERE account_id=? AND code=?', [req.account, code]);
    if (!rows.length) return res.status(404).json({ error: 'Booking not found.' });
    const ticket = await booking.inspect(code);
    res.json(ticket);
  }));
  router.put('/', wrap(async (req, res) => {
    const { phone, enabled } = req.body || {};
    if (typeof enabled === 'boolean' && phone === undefined) {
      if (enabled && !scheduled) return res.status(409).json({ error: 'This server has no background worker.' });
      await pool.execute(`INSERT INTO automation_settings (account_id, enabled) VALUES (?, ?)
        ON DUPLICATE KEY UPDATE enabled=VALUES(enabled), revision=revision+1, checked_at=NULL, status=NULL`,
        [req.account, enabled]);
      if (enabled) void tick();
    } else if (typeof phone === 'string' && enabled === undefined) {
      const number = phone.replace(/[ ()-]/g, '');
      if (number && !/^\+[1-9]\d{7,14}$/.test(number)) return res.status(400).json({ error: 'Enter the country code and number, starting with +.' });
      await pool.execute(`INSERT INTO automation_settings (account_id, phone) VALUES (?, ?)
        ON DUPLICATE KEY UPDATE phone=VALUES(phone)`, [req.account, number]);
    } else return res.status(400).json({ error: 'Change either the number or the automation switch.' });
    res.json(await read(req.account));
  }));
  return router;
}
