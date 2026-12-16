import express from 'express';
import { createHash, randomBytes, randomUUID, scrypt as scryptCallback, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import { rateLimit } from 'express-rate-limit';

const scrypt = promisify(scryptCallback);
const cookieName = 'voltron_session';
const cookieLifetimeSeconds = 60 * 60 * 24 * 365 * 10;
const uuidPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;

function readCookie(req, name) {
  const cookies = String(req.headers.cookie || '').split(';');
  const row = cookies.map(value => value.trim()).find(value => value.startsWith(`${name}=`));
  return row ? row.slice(name.length + 1) : '';
}
const digest = token => createHash('sha256').update(token).digest('hex');
const normalizeEmail = value => String(value || '').trim().toLowerCase();
function validateCredentials(emailValue, passwordValue) {
  const email = normalizeEmail(emailValue);
  const password = typeof passwordValue === 'string' ? passwordValue : '';
  if (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    const error = new Error('Enter a valid email address.'); error.status = 400; throw error;
  }
  if (Buffer.byteLength(password, 'utf8') < 8 || Buffer.byteLength(password, 'utf8') > 1024) {
    const error = new Error('Password must be at least 8 characters.'); error.status = 400; throw error;
  }
  return { email, password };
}
async function hashPassword(password) {
  const salt = randomBytes(16);
  const hash = await scrypt(password, salt, 64, { N: 16384, r: 8, p: 1, maxmem: 64 * 1024 * 1024 });
  return `scrypt$${salt.toString('hex')}$${hash.toString('hex')}`;
}
async function passwordMatches(password, encoded) {
  const [, saltHex, hashHex] = String(encoded || '').split('$');
  if (!/^[a-f0-9]{32}$/i.test(saltHex || '') || !/^[a-f0-9]{128}$/i.test(hashHex || '')) return false;
  const candidate = await scrypt(password, Buffer.from(saltHex, 'hex'), 64, { N: 16384, r: 8, p: 1, maxmem: 64 * 1024 * 1024 });
  return timingSafeEqual(candidate, Buffer.from(hashHex, 'hex'));
}
function setSessionCookie(res, token) {
  const secure = process.env.NODE_ENV === 'production' ? '; Secure' : '';
  res.setHeader('Set-Cookie', `${cookieName}=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${cookieLifetimeSeconds}${secure}`);
}
function clearSessionCookie(res) {
  const secure = process.env.NODE_ENV === 'production' ? '; Secure' : '';
  res.setHeader('Set-Cookie', `${cookieName}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${secure}`);
}

export function authRouter(pool) {
  const router = express.Router();
  const respond = handler => (req, res, next) => Promise.resolve(handler(req, res)).catch(next);
  const loginLimit = rateLimit({ windowMs: 15 * 60 * 1000, limit: 12, standardHeaders: 'draft-8', legacyHeaders: false,
    message: { error: 'Too many sign-in attempts. Wait a little while and try again.' } });
  router.use(['/signup', '/login'], loginLimit);
  async function migrateBrowserAccount(legacyId, userId) {
    // A browser-supplied ID is not proof of ownership of a remote ledger.
    if (process.env.NODE_ENV === 'production') return;
    if (!uuidPattern.test(String(legacyId || '')) || legacyId === userId) return;
    const connection = await pool.getConnection();
    try {
      await connection.beginTransaction();
      const [legacySettings] = await connection.execute('SELECT account_id FROM accounting_settings WHERE account_id = ? FOR UPDATE', [legacyId]);
      const [userSettings] = await connection.execute('SELECT account_id FROM accounting_settings WHERE account_id = ? FOR UPDATE', [userId]);
      if (legacySettings.length && !userSettings.length) {
        await connection.execute('UPDATE accounting_settings SET account_id = ? WHERE account_id = ?', [userId, legacyId]);
      } else if (legacySettings.length) {
        await connection.execute('DELETE FROM accounting_settings WHERE account_id = ?', [legacyId]);
      }
      await connection.execute('UPDATE accounting_entries SET account_id = ? WHERE account_id = ?', [userId, legacyId]);
      await connection.execute('UPDATE accounting_audit SET account_id = ? WHERE account_id = ?', [userId, legacyId]);
      await connection.commit();
    } catch (error) { await connection.rollback(); throw error; }
    finally { connection.release(); }
  }
  async function issueSession(user, res) {
    const token = randomBytes(32).toString('hex');
    await pool.execute('INSERT INTO auth_sessions (token_hash, user_id) VALUES (?, ?)', [digest(token), user.id]);
    setSessionCookie(res, token);
    return { id: user.id, email: user.email };
  }
  router.post('/signup', respond(async (req, res) => {
    const { email, password } = validateCredentials(req.body?.email, req.body?.password);
    const id = randomUUID();
    const passwordHash = await hashPassword(password);
    try {
      await pool.execute('INSERT INTO auth_users (id, email, password_hash) VALUES (?, ?, ?)', [id, email, passwordHash]);
    } catch (error) {
      if (error.code === 'ER_DUP_ENTRY') { const conflict = new Error('An account with this email already exists. Log in instead.'); conflict.status = 409; throw conflict; }
      throw error;
    }
    await migrateBrowserAccount(req.body?.legacySlipId, id);
    const user = { id, email };
    res.status(201).json({ user: await issueSession(user, res) });
  }));
  router.post('/login', respond(async (req, res) => {
    const { email, password } = validateCredentials(req.body?.email, req.body?.password);
    const [rows] = await pool.execute('SELECT id, email, password_hash FROM auth_users WHERE email = ? LIMIT 1', [email]);
    const dummyHash = `scrypt$${'0'.repeat(32)}$${'0'.repeat(128)}`;
    const matches = await passwordMatches(password, rows[0]?.password_hash || dummyHash);
    if (!rows[0] || !matches) { const error = new Error('Email or password is incorrect.'); error.status = 401; throw error; }
    await migrateBrowserAccount(req.body?.legacySlipId, rows[0].id);
    res.json({ user: await issueSession(rows[0], res) });
  }));
  router.get('/me', respond(async (req, res) => {
    const token = readCookie(req, cookieName);
    if (!/^[a-f0-9]{64}$/i.test(token)) return res.json({ user: null });
    const [rows] = await pool.execute('SELECT u.id, u.email FROM auth_sessions s JOIN auth_users u ON u.id = s.user_id WHERE s.token_hash = ? LIMIT 1', [digest(token)]);
    if (!rows[0]) { clearSessionCookie(res); return res.json({ user: null }); }
    res.json({ user: rows[0] });
  }));
  router.post('/logout', respond(async (req, res) => {
    const token = readCookie(req, cookieName);
    if (/^[a-f0-9]{64}$/i.test(token)) await pool.execute('DELETE FROM auth_sessions WHERE token_hash = ?', [digest(token)]);
    clearSessionCookie(res);
    res.json({ ok: true });
  }));
  return router;
}

export function requireUser(pool) {
  return async (req, res, next) => {
    try {
      const token = readCookie(req, cookieName);
      if (!/^[a-f0-9]{64}$/i.test(token)) return res.status(401).json({ error: 'Sign in to continue.' });
      const [rows] = await pool.execute('SELECT u.id, u.email FROM auth_sessions s JOIN auth_users u ON u.id = s.user_id WHERE s.token_hash = ? LIMIT 1', [digest(token)]);
      if (!rows[0]) { clearSessionCookie(res); return res.status(401).json({ error: 'Your session is no longer valid. Please log in again.' }); }
      req.user = rows[0];
      req.slip = rows[0].id;
      next();
    } catch (error) { next(error); }
  };
}
