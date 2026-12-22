import express from 'express';
import { today } from './live-feed.js';
import { createPredictionStore } from './prediction-store.js';
import { rankLegs, selectLegs, marketOption, verifyAcca, messageFor } from './auto-picks.js';
import { suggestedUnit } from '../src/stake.js';
import { createTelegramBot, formatBookingMessage, formatSettlementMessage, formatKillSwitchMessage, webhookSecretFor, telegramLinkPayload, verifyTelegramLinkPayload } from './telegram.js';
import { timingSafeEqual } from 'node:crypto';
import { STAKE_MODES, evaluateAutoStake, attemptStateFor, autoPlacementEnabled, automaticLossKill } from './auto-staking.js';
import { createAutomationTables } from './automation-schema.js';
import { nextRefreshAt, SYNC_SECONDS, sportyBetAutomationEnabled, SPORTYBET_OFF_REASON } from './sportybet-sync.js';

const decode = value => typeof value === 'string' ? JSON.parse(value) : value;
const wrap = fn => (req, res, next) => fn(req, res).catch(next);
const kinds = ['prematch', 'live'];
const EXPIRY_HOURS = 12;

async function history(db, account) {
  const [rows] = await db.execute(`SELECT DATE_FORMAT(day, '%Y-%m-%d') AS day, kind, code, stake, selection,
    result, settled_at, created_at, expires_at FROM automation_bookings
    WHERE account_id = ? AND deleted_at IS NULL ORDER BY created_at DESC LIMIT 100`, [account]);
  return rows.map(row => {
    const raw = decode(row.selection);
    const selections = Array.isArray(raw) ? raw : [raw];
    const item = { ...row, selections };
    return { ...item, message: messageFor(item) };
  });
}

// Fire-and-forget Telegram update for one user, when they linked a chat.
export async function notifyTelegram(db, telegram, account, text) {
  if (!telegram) return;
  try {
    const [[settings]] = await db.execute('SELECT telegram_chat_id FROM automation_settings WHERE account_id=?', [account]);
    if (settings?.telegram_chat_id) await telegram.send(settings.telegram_chat_id, text);
  } catch (error) { console.warn('Telegram update failed:', error.code || 'internal'); }
}

// Tickets settle automatically: pending bookings whose games have started
// (expires_at is the earliest kickoff / booking deadline) are checked against
// SportyBet and marked won/lost with no manual action. A ticket stays pending
// until SportyBet confirms the result; check failures never settle a ticket.
export async function settlePendingBookings(db, booking, { account = null, limit = 20, skip = null, onCheck = null, telegram = null } = {}) {
  if (!booking?.check) return 0;
  const safeLimit = Math.max(1, Math.min(50, Math.trunc(limit) || 20));
  const [rows] = await db.execute(
    `SELECT id, account_id, code, stake, kind FROM automation_bookings
     WHERE result IS NULL AND deleted_at IS NULL AND expires_at <= UTC_TIMESTAMP(3)
     ${account ? 'AND account_id = ?' : ''}
     ORDER BY expires_at ASC LIMIT ${safeLimit}`,
    account ? [account] : []);
  let settled = 0;
  for (const row of rows) {
    if (skip?.has(row.code)) continue;
    try {
      onCheck?.(row.code);
      const details = await booking.check(row.code, Number(row.stake));
      if (!['won', 'lost'].includes(details?.status)) continue;
      const [update] = await db.execute(
        'UPDATE automation_bookings SET result=?, settled_at=UTC_TIMESTAMP(3) WHERE id=? AND result IS NULL AND deleted_at IS NULL',
        [details.status, row.id]);
      if (update.affectedRows) {
        settled++;
        await notifyTelegram(db, telegram, row.account_id,
          formatSettlementMessage({ ...row, result: details.status })).catch(() => {});
      }
    } catch (error) {
      console.warn('Automatic settlement check failed:', row.code, error.code || error.status || 'internal');
    }
  }
  return settled;
}

// Reconcile the automatic kill switch for one user: trip it when the 3rd
// consecutive Voltron loss settles today, keep the stored boundary after it
// expires so the streak resets, and audit each trip once.
export async function refreshAutomaticKillSwitch(db, account, { settings = undefined, bookings = null, now = Date.now(), telegram = null } = {}) {
  if (settings === undefined) {
    const [[row]] = await db.execute(
      'SELECT kill_switch, auto_kill_until FROM automation_settings WHERE account_id=?', [account]);
    settings = row || null;
  }
  if (!settings) return { active: false, until: null, triggered: false, consecutiveLosses: 0 };
  bookings ??= await history(db, account);
  const state = automaticLossKill({ results: bookings, now, pausedUntil: settings.auto_kill_until });
  const stored = settings.auto_kill_until ? new Date(settings.auto_kill_until).getTime() : null;
  if (state.until && state.until !== stored) {
    await db.execute('UPDATE automation_settings SET auto_kill_until=? WHERE account_id=?',
      [new Date(state.until), account]);
    settings.auto_kill_until = new Date(state.until);
    if (state.triggered) {
      await db.execute(
        'INSERT INTO stake_audit_log (account_id, code, event, detail, created_at) VALUES (?, NULL, ?, ?, UTC_TIMESTAMP(3))',
        [account, 'auto_kill_switch_on', JSON.stringify({
          consecutiveLosses: state.consecutiveLosses,
          resumesAt: new Date(state.until).toISOString(),
        })]).catch(() => {});
      void notifyTelegram(db, telegram, account, formatKillSwitchMessage(state.until));
    }
  }
  return state;
}

export function nextStake(stats, previous) {
  const recorded = new Set(stats.all.map(ticket => ticket.bookingCode));
  const reserved = previous.filter(b => !recorded.has(b.code)).reduce((sum, b) => sum + Number(b.stake), 0);
  const cents = suggestedUnit(stats, reserved);
  return cents >= 1000 ? cents : 0;
}

export async function recordStakeAttempt(db, account, booked, stats, { mode, killSwitch, autoKill = null }) {
  const [attemptsToday] = await db.execute(
    `SELECT code, state, stake, created_at FROM stake_attempts
     WHERE account_id=? AND created_at >= UTC_TIMESTAMP(3) - INTERVAL 24 HOUR
     ORDER BY created_at ASC`, [account]);
  autoKill ??= await refreshAutomaticKillSwitch(db, account);
  const evaluation = evaluateAutoStake({
    mode, killSwitch: Boolean(killSwitch) || autoKill.active, overview: stats, attemptsToday,
    consecutiveLosses: autoKill.consecutiveLosses,
    combinedOdds: booked.combinedOdds ?? null, expiresAt: booked.expires_at,
    placementEnabled: autoPlacementEnabled(),
  });
  const state = attemptStateFor(mode, evaluation);
  const [insert] = await db.execute(
    `INSERT IGNORE INTO stake_attempts
     (account_id, code, mode, state, stake, combined_odds, checks, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, UTC_TIMESTAMP(3), UTC_TIMESTAMP(3))`,
    [account, booked.code, mode, state, evaluation.stake,
     booked.combinedOdds ?? null, JSON.stringify(evaluation.checks)]);
  if (insert.affectedRows) {
    await db.execute(
      'INSERT INTO stake_audit_log (account_id, code, event, detail, created_at) VALUES (?, ?, ?, ?, UTC_TIMESTAMP(3))',
      [account, booked.code, 'stake_' + state,
       JSON.stringify({ mode, stake: evaluation.stake, checks: evaluation.checks })]);
    if (evaluation.allowed && evaluation.stake && evaluation.stake !== booked.stake) {
      await db.execute('UPDATE automation_bookings SET stake=? WHERE account_id=? AND code=?',
        [evaluation.stake, account, booked.code]);
      booked.stake = evaluation.stake;
    }
  }
  return { state, ...evaluation };
}

export async function runAccount({ db, booking, overview, predictions, telegram }, { account_id: account, revision, stake_mode: stakeMode = 'booking', kill_switch: killSwitch = false, auto_kill_until = null }) {
  const day = today();
  const bookings = await history(db, account);
  const autoKill = await refreshAutomaticKillSwitch(db, account, {
    settings: { kill_switch: killSwitch, auto_kill_until }, bookings, telegram });
  if (autoKill.active) {
    await db.execute('UPDATE automation_settings SET checked_at=UTC_TIMESTAMP(3), status=? WHERE account_id=? AND revision=?',
      ['Kill switch on after 3 losses in a row. Voltron resumes automatically tomorrow.', account, revision]);
    return;
  }
  const previous = bookings.filter(item => item.day === day);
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
      const bookedFixtures = new Set(previous.flatMap(b => {
        const legs = Array.isArray(b.selections) ? b.selections : [b.selection].filter(Boolean);
        return legs.map(s => s.fixtureId);
      }));
      const bookedOptions = new Set(previous.flatMap(b => {
        const legs = Array.isArray(b.selections) ? b.selections : [b.selection].filter(Boolean);
        return legs.map(s => marketOption(s.id));
      }));
      const ranked = rankLegs(board, await predictions.list(day), kind);
      const candidates = selectLegs(ranked, bookedFixtures, bookedOptions);
      if (!candidates.length) { notes.push(kind + ': fewer than 5 qualifying fixtures available (no straight home/away win).'); continue; }
      const result = await verifyAcca(ranked, booking, active, bookedFixtures, bookedOptions);
      if (!result) { notes.push(kind + ': could not verify a multi-game acca at minimum 3.00 combined odds this scan.'); continue; }
      const stake = nextStake(await overview(account), previous);
      if (!stake || result.expires <= Date.now() || today() !== day) continue;
      const [insert] = await db.execute(`INSERT INTO automation_bookings
        (account_id, day, kind, code, stake, selection, created_at, expires_at)
        SELECT account_id, ?, ?, ?, ?, ?, UTC_TIMESTAMP(3), ? FROM automation_settings
        WHERE account_id=? AND revision=? AND enabled=1`,
        [day, kind, result.code, stake, JSON.stringify(result.selections), new Date(result.expires), account, revision]);
      if (!insert.affectedRows) return;
      const booked = { ...result, stake, kind, expires_at: new Date(result.expires).toISOString() };
      previous.push(booked);
      if (['dry-run', 'confirm', 'auto'].includes(stakeMode)) {
        try {
          booked.stakeAttempt = await recordStakeAttempt(db, account, booked,
            await overview(account), { mode: stakeMode, killSwitch: Boolean(killSwitch), autoKill });
        } catch (error) {
          console.warn('Auto-staking evaluation failed:', error.code || 'internal');
        }
      }
      // Telegram notification — fire and forget.
      await notifyTelegram(db, telegram, account, formatBookingMessage(booked)).catch(() => {});
    } catch (error) {
      console.warn('Booking scan failed:', kind, error.code || error.status || 'internal');
      notes.push(kind + ': scan unavailable. Retrying.');
    }
  }
  const booked = previous.length;
  await db.execute('UPDATE automation_settings SET checked_at=UTC_TIMESTAMP(3), status=? WHERE account_id=? AND revision=?',
    [notes.join(' ') || (booked ? `${booked} acca${booked > 1 ? 's' : ''} today. Scanning for more.` : 'Scanning for multi-game picks at minimum 3.00 combined odds, no straight home/away win.'), account, revision]);
}

export function automationRouter({ pool, booking, overview, telegram = null, scheduled = process.env.VERCEL !== '1' }) {
  const router = express.Router();
  // Vercel's API entry does not run database-setup, so migrate automation
  // tables/columns lazily once per process before any automation route.
  let schemaReady = null;
  router.use((req, res, next) => {
    schemaReady ??= createAutomationTables(pool).catch(error => {
      console.warn('Automation schema migration unavailable:', error.code || 'internal');
    });
    schemaReady.then(() => next(), next);
  });
  const predictions = createPredictionStore(pool);
  let running = false;
  const settlementCheckedAt = new Map(); // code -> last automatic check (ms)
  let lastScanAt = 0; // on-read scan throttle where no worker runs (Vercel)

  async function expireOldPending() {
    // Soft-delete pending tickets (no result) older than EXPIRY_HOURS.
    await pool.execute(`UPDATE automation_bookings SET deleted_at = UTC_TIMESTAMP(3)
      WHERE result IS NULL AND deleted_at IS NULL
        AND created_at < UTC_TIMESTAMP() - INTERVAL ? HOUR`, [EXPIRY_HOURS]);
  }

  async function tick() {
    if (!sportyBetAutomationEnabled()) return; // off until official SportyBet access
    if (running) return;
    running = true;
    let db;
    try {
      db = await pool.getConnection();
      const [[lock]] = await db.query("SELECT GET_LOCK('voltron.booking.scan', 0) AS acquired");
      if (!lock.acquired) return;
      try {
        await settlePendingBookings(db, booking, { limit: 20, telegram });
        await expireOldPending();
        const [accounts] = await db.execute(`SELECT account_id, revision, stake_mode, kill_switch, auto_kill_until FROM automation_settings
          WHERE enabled=1 AND (checked_at IS NULL OR checked_at < UTC_TIMESTAMP() - INTERVAL 9 MINUTE)
          ORDER BY checked_at LIMIT 25`);
        for (const item of accounts) {
          try { await runAccount({ db, booking, predictions, overview, telegram }, item); }
          catch (error) { console.warn('Automation unavailable:', error.code || 'internal'); }
        }
      } finally { await db.query("SELECT RELEASE_LOCK('voltron.booking.scan')"); }
    } catch (error) { console.warn('Booking worker unavailable:', error.code || 'internal'); }
    finally { db?.release(); running = false; }
  }

  if (scheduled) {
    setInterval(tick, 600000).unref();
    void tick();
  }

  async function read(account) {
    // No background worker on Vercel, so settle on read too (the bookings
    // page polls): throttled to one SportyBet check per ticket per 10 minutes.
    const now = Date.now();
    const skip = new Set([...settlementCheckedAt]
      .filter(([, at]) => now - at < 600000).map(([code]) => code));
    if (sportyBetAutomationEnabled()) await settlePendingBookings(pool, booking, {
      account, limit: 5, skip, telegram,
      onCheck: code => settlementCheckedAt.set(code, Date.now()),
    }).catch(error => console.warn('Automatic settlement unavailable:', error.code || 'internal'));
    if (!scheduled && now - lastScanAt > 10 * 60 * 1000) {
      lastScanAt = now;
      void tick(); // booking + auto-staking scan; DB lock prevents overlaps
    }
    const [[settings]] = await pool.execute(
      'SELECT phone, telegram_chat_id, enabled, stake_mode, kill_switch, auto_kill_until, status, checked_at FROM automation_settings WHERE account_id=?', [account]);
    const bookings = await history(pool, account);
    const autoKill = await refreshAutomaticKillSwitch(pool, account, { settings: settings || null, bookings, telegram })
      .catch(() => ({ active: false, until: null, consecutiveLosses: 0 }));
    let attempts = [], accounting = null;
    try {
      const [rows] = await pool.execute(
        `SELECT code, mode, state, stake, combined_odds, checks, created_at FROM stake_attempts
         WHERE account_id=? ORDER BY created_at DESC LIMIT 20`, [account]);
      attempts = rows.map(row => ({ ...row, checks: decode(row.checks) }));
    } catch { /* stake_attempts table may not exist on older installs */ }
    try {
      const stats = await overview(account);
      const todayBookings = bookings.filter(b => b.day === today());
      accounting = {
        balance: stats.balance,
        openingBalance: stats.settings.openingBalance,
        targetProfit: stats.settings.targetProfit,
        goalStyle: stats.settings.goalStyle,
        maxStake: stats.settings.maxStake,
        monthlyStakeBudget: stats.settings.monthlyStakeBudget,
        monthlyLossLimit: stats.settings.monthlyLossLimit,
        monthlyStakeUsed: stats.monthly.stakeUsed,
        monthlyNet: stats.monthly.net,
        nextStake: nextStake(stats, todayBookings),
      };
    } catch { /* accounting preview is best-effort */ }
    return {
      phone: settings?.phone || '',
      telegramLinked: Boolean(settings?.telegram_chat_id),
      telegramBotUsername: (process.env.TELEGRAM_BOT_USERNAME || '').replace(/^@/, '') || null,
      // Fresh signed link each read; expires in 15 minutes.
      telegramLinkPayload: process.env.TELEGRAM_BOT_TOKEN
        ? telegramLinkPayload(process.env.TELEGRAM_BOT_TOKEN, account) : null,
      enabled: Boolean(settings?.enabled),
      sportyBetAutomation: { enabled: sportyBetAutomationEnabled(),
        reason: sportyBetAutomationEnabled() ? null : SPORTYBET_OFF_REASON,
        switch: 'SPORTYBET_AUTOMATION=on' },
      scheduled,
      status: settings?.status,
      checkedAt: settings?.checked_at,
      syncIntervalSeconds: SYNC_SECONDS,
      nextRefreshAt: nextRefreshAt(settings?.checked_at
        ? new Date(settings.checked_at).getTime() : Date.now()),
      bookings,
      autoStaking: {
        mode: settings?.stake_mode || 'booking',
        killSwitch: Boolean(settings?.kill_switch),
        autoKillSwitch: autoKill.active,
        autoKillUntil: autoKill.active ? new Date(autoKill.until).toISOString() : null,
        consecutiveLosses: autoKill.consecutiveLosses,
        placementEnabled: autoPlacementEnabled(),
        attempts,
        accounting,
      },
    };
  }

  router.get('/', wrap(async (req, res) => res.json(await read(req.account))));

  // GET /ticket/:code — load live legs from SportyBet.
  router.get('/ticket/:code', wrap(async (req, res) => {
    const code = String(req.params.code || '').trim().toUpperCase();
    if (!/^[A-Z0-9]{4,24}$/.test(code)) return res.status(400).json({ error: 'Invalid booking code.' });
    const [rows] = await pool.execute(
      'SELECT stake FROM automation_bookings WHERE account_id=? AND code=? AND deleted_at IS NULL', [req.account, code]);
    if (!rows.length) return res.status(404).json({ error: 'Booking not found.' });
    const ticket = booking.check
      ? await booking.check(code, Number(rows[0].stake))
      : await booking.inspect(code);
    res.json(ticket);
  }));

  // DELETE /:code — soft-delete a ticket.
  router.delete('/:code', wrap(async (req, res) => {
    const code = String(req.params.code || '').trim().toUpperCase();
    if (!/^[A-Z0-9]{4,24}$/.test(code)) return res.status(400).json({ error: 'Invalid booking code.' });
    const [r] = await pool.execute(
      'UPDATE automation_bookings SET deleted_at=UTC_TIMESTAMP(3) WHERE account_id=? AND code=? AND deleted_at IS NULL',
      [req.account, code]);
    if (!r.affectedRows) return res.status(404).json({ error: 'Booking not found.' });
    res.json(await read(req.account));
  }));

  // PUT /telegram — unlink only. Linking happens through the signed,
  // expiring deep link (see telegramLinkPayload), never by typing a chat
  // ID: an arbitrary chatId here let any account point bot messages at a
  // stranger's chat (security audit 2026-12-22).
  router.put('/telegram', wrap(async (req, res) => {
    const { chatId } = req.body || {};
    if (chatId !== null)
      return res.status(400).json({ error: 'Link Telegram with the connect button, so the chat proves it is yours.' });
    await pool.execute('UPDATE automation_settings SET telegram_chat_id=NULL WHERE account_id=?', [req.account]);
    res.json(await read(req.account));
  }));

  // POST /stake-attempts/:code/confirm — owner approves a confirm-mode stake.
  // Approval records the decision; the owner then places the stake in
  // SportyBet themselves (automated placement is disabled, see auto-staking.js).
  router.post('/stake-attempts/:code/confirm', wrap(async (req, res) => {
    const code = String(req.params.code || '').trim().toUpperCase();
    if (!/^[A-Z0-9]{4,24}$/.test(code)) return res.status(400).json({ error: 'Invalid booking code.' });
    const autoKill = await refreshAutomaticKillSwitch(pool, req.account, { telegram });
    if (autoKill.active)
      return res.status(409).json({ error: 'Kill switch is on after 3 losses in a row. Voltron resumes automatically tomorrow.' });
    const [update] = await pool.execute(
      `UPDATE stake_attempts SET state='confirmed', updated_at=UTC_TIMESTAMP(3)
       WHERE account_id=? AND code=? AND state='awaiting_confirmation'`, [req.account, code]);
    if (!update.affectedRows) return res.status(409).json({ error: 'No stake is awaiting confirmation for this code.' });
    await pool.execute(
      'INSERT INTO stake_audit_log (account_id, code, event, detail, created_at) VALUES (?, ?, ?, ?, UTC_TIMESTAMP(3))',
      [req.account, code, 'stake_confirmed', JSON.stringify({ by: 'owner' })]);
    res.json(await read(req.account));
  }));

  router.put('/', wrap(async (req, res) => {
    const { phone, enabled, stakeMode, killSwitch } = req.body || {};
    if (typeof killSwitch === 'boolean' && phone === undefined && enabled === undefined && stakeMode === undefined) {
      await pool.execute(`INSERT INTO automation_settings (account_id, kill_switch, stake_mode) VALUES (?, ?, ?)
        ON DUPLICATE KEY UPDATE kill_switch=VALUES(kill_switch),
          stake_mode=IF(VALUES(kill_switch), 'off', stake_mode), revision=revision+1`,
        [req.account, killSwitch, killSwitch ? 'off' : 'booking']);
    } else if (typeof stakeMode === 'string' && phone === undefined && enabled === undefined && killSwitch === undefined) {
      if (!STAKE_MODES.includes(stakeMode)) return res.status(400).json({ error: 'Unknown staking mode.' });
      if (stakeMode === 'auto' && !autoPlacementEnabled())
        return res.status(409).json({ error: 'Auto placement is disabled: SportyBet terms prohibit automated betting. Use dry-run or confirm mode.' });
      await pool.execute(`INSERT INTO automation_settings (account_id, stake_mode, kill_switch) VALUES (?, ?, 0)
        ON DUPLICATE KEY UPDATE stake_mode=VALUES(stake_mode), kill_switch=0, revision=revision+1`,
        [req.account, stakeMode]);
    } else
    if (typeof enabled === 'boolean' && phone === undefined) {
      await pool.execute(`INSERT INTO automation_settings (account_id, enabled) VALUES (?, ?)
        ON DUPLICATE KEY UPDATE enabled=VALUES(enabled), revision=revision+1, checked_at=NULL, status=NULL`,
        [req.account, enabled]);
      if (enabled) void tick();
    } else if (typeof phone === 'string' && enabled === undefined) {
      const number = phone.replace(/[ ()-]/g, '');
      if (number && !/^\+[1-9]\d{7,14}$/.test(number))
        return res.status(400).json({ error: 'Enter the country code and number, starting with +.' });
      await pool.execute(`INSERT INTO automation_settings (account_id, phone) VALUES (?, ?)
        ON DUPLICATE KEY UPDATE phone=VALUES(phone)`, [req.account, number]);
    } else return res.status(400).json({ error: 'Change one setting at a time.' });
    res.json(await read(req.account));
  }));

  return router;
}

// Telegram bot "Voltron": profile and webhook are configured from code on
// startup, so the only manual steps are creating the bot in BotFather and
// putting TELEGRAM_BOT_TOKEN + TELEGRAM_BOT_USERNAME in the host environment.
let sharedBot;
export function createBot(pool) {
  if (sharedBot !== undefined) return sharedBot;
  const token = process.env.TELEGRAM_BOT_TOKEN;
  if (!token) return (sharedBot = null);
  const bot = createTelegramBot(token, {
    async onChatId(chatId, payload) {
      // payload is the text after /start — a signed, expiring link token,
      // never the bare account id.
      const accountId = verifyTelegramLinkPayload(token, payload);
      if (!accountId) return false;
      const [users] = await pool.execute('SELECT 1 FROM auth_users WHERE id=?', [accountId]);
      if (!users.length) return false;
      const [[previous]] = await pool.execute(
        'SELECT telegram_chat_id FROM automation_settings WHERE account_id=?', [accountId]);
      await pool.execute(`INSERT INTO automation_settings (account_id, telegram_chat_id) VALUES (?, ?)
        ON DUPLICATE KEY UPDATE telegram_chat_id=VALUES(telegram_chat_id)`, [accountId, chatId]);
      // Tell the previously linked chat it was replaced, so a hijack is
      // visible instead of silent.
      if (previous?.telegram_chat_id && Number(previous.telegram_chat_id) !== Number(chatId)) {
        await bot.send(previous.telegram_chat_id,
          'Your Voltron Telegram link was moved to a different chat. If that was not you, reconnect from the Bookings page.').catch(() => {});
      }
      return true;
    },
  });
  const host = process.env.APP_URL || (process.env.VERCEL_PROJECT_PRODUCTION_URL
    ? 'https://' + process.env.VERCEL_PROJECT_PRODUCTION_URL : null);
  const webhookUrl = host ? host.replace(/\/$/, '') + '/api/telegram/webhook' : null;
  // Only the web app (re)configures the bot profile/webhook. One-shot
  // sync runs must not: Telegram rate-limits setMyName hard (retry after
  // ~19 hours observed), and the webhook is already set.
  if (!process.env.GITHUB_ACTIONS) void bot.configure({ webhookUrl }).catch(() => {});
  if (!webhookUrl) bot.startPolling(); // local dev has no public webhook
  return (sharedBot = bot);
}

// Public webhook Telegram calls on Vercel. The secret header is derived from
// the bot token, so only Telegram (told the secret in setWebhook) gets in.
export function telegramWebhookRouter(pool) {
  const router = express.Router();
  router.post('/webhook', wrap(async (req, res) => {
    const token = process.env.TELEGRAM_BOT_TOKEN;
    if (!token) return res.status(404).json({ error: 'Telegram bot is not configured.' });
    const given = Buffer.from(String(req.get('x-telegram-bot-api-secret-token') || ''));
    const expected = Buffer.from(webhookSecretFor(token));
    if (given.length !== expected.length || !timingSafeEqual(given, expected))
      return res.status(401).json({ error: 'Invalid webhook secret.' });
    await createBot(pool)?.handleUpdate(req.body);
    res.json({ ok: true });
  }));
  return router;
}

// Full booking scan for every enabled account, callable outside the web
// app. The 10-minute sync runs this immediately after fresh fixtures land,
// so tickets (and their Telegram messages) go out the moment the page
// updates, not whenever someone next opens Bookings.
export async function runAutomationTick(pool, { booking, overview, telegram = null } = {}) {
  if (!sportyBetAutomationEnabled()) return { scanned: 0, disabled: true, reason: SPORTYBET_OFF_REASON };
  const predictions = createPredictionStore(pool);
  const db = await pool.getConnection();
  try {
    const [[lock]] = await db.query("SELECT GET_LOCK('voltron.booking.scan', 0) AS acquired");
    if (!lock.acquired) return { scanned: 0, locked: true };
    try {
      const [accounts] = await db.execute(`SELECT account_id, revision, stake_mode, kill_switch, auto_kill_until
        FROM automation_settings WHERE enabled=1 ORDER BY checked_at LIMIT 25`);
      for (const item of accounts) {
        try { await runAccount({ db, booking, predictions, overview, telegram }, item); }
        catch (error) { console.warn('Automation unavailable:', error.code || error.message || 'internal'); }
      }
      return { scanned: accounts.length };
    } finally { await db.query("SELECT RELEASE_LOCK('voltron.booking.scan')"); }
  } finally { db.release(); }
}
