import express from 'express';
import { createHash, randomBytes, randomUUID, scrypt as scryptCallback, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import { rateLimit } from 'express-rate-limit';

const scrypt = promisify(scryptCallback);
const cookieName = 'voltron_session';
const cookieLifetimeSeconds = 60 * 60 * 24 * 7;
async function sessionUser(pool, token) {
  const [rows] = await pool.execute(
    'SELECT u.id, u.email FROM auth_sessions s JOIN auth_users u ON u.id = s.user_id WHERE s.token_hash = ? AND s.created_at > TIMESTAMPADD(SECOND, ?, CURRENT_TIMESTAMP) LIMIT 1',
    [digest(token), -cookieLifetimeSeconds]);
  return rows[0];
}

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
  // Secure unless explicitly in local development: a missing NODE_ENV in
  // production must not send the session cookie over plain HTTP.
  const secure = process.env.NODE_ENV === 'development' ? '' : '; Secure';
  res.setHeader('Set-Cookie', `${cookieName}=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${cookieLifetimeSeconds}${secure}`);
}
function clearSessionCookie(res) {
  const secure = process.env.NODE_ENV === 'development' ? '' : '; Secure';
  res.setHeader('Set-Cookie', `${cookieName}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${secure}`);
}

export function authRouter(pool) {
  const router = express.Router();
  const respond = handler => (req, res, next) => Promise.resolve(handler(req, res)).catch(next);
  const loginLimit = rateLimit({ windowMs: 15 * 60 * 1000, limit: 12, standardHeaders: 'draft-8', legacyHeaders: false,
    message: { error: 'Too many sign-in attempts. Wait a little while and try again.' } });
  router.use(['/signup', '/login'], loginLimit);
  async function issueSession(user, res) {
    const token = randomBytes(32).toString('hex');
    await pool.execute('INSERT INTO auth_sessions (token_hash, user_id) VALUES (?, ?)', [digest(token), user.id]);
    // Housekeeping: expired rows never linger, and concurrent sessions are
    // capped so a stolen cookie has a bounded life (security audit).
    await pool.execute(
      'DELETE FROM auth_sessions WHERE created_at <= TIMESTAMPADD(SECOND, ?, CURRENT_TIMESTAMP)',
      [-cookieLifetimeSeconds]).catch(() => {});
    await pool.execute(
      `DELETE FROM auth_sessions WHERE user_id = ? AND token_hash NOT IN
         (SELECT token_hash FROM (SELECT token_hash FROM auth_sessions
            WHERE user_id = ? ORDER BY created_at DESC LIMIT 5) recent)`,
      [user.id, user.id]).catch(() => {});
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
    const user = { id, email };
    res.status(201).json({ user: await issueSession(user, res) });
  }));
  router.post('/login', respond(async (req, res) => {
    const { email, password } = validateCredentials(req.body?.email, req.body?.password);
    const [rows] = await pool.execute('SELECT id, email, password_hash FROM auth_users WHERE email = ? LIMIT 1', [email]);
    const dummyHash = `scrypt$${'0'.repeat(32)}$${'0'.repeat(128)}`;
    const matches = await passwordMatches(password, rows[0]?.password_hash || dummyHash);
    if (!rows[0] || !matches) { const error = new Error('Email or password is incorrect.'); error.status = 401; throw error; }
    res.json({ user: await issueSession(rows[0], res) });
  }));
  router.get('/me', respond(async (req, res) => {
    const token = readCookie(req, cookieName);
    if (!/^[a-f0-9]{64}$/i.test(token)) return res.json({ user: null });
    const user = await sessionUser(pool, token);
    if (!user) clearSessionCookie(res);
    res.json({ user: user || null });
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
      const user = await sessionUser(pool, token);
      if (!user) { clearSessionCookie(res); return res.status(401).json({ error: 'Your session is no longer valid. Please log in again.' }); }
      req.user = user;
      req.slip = user.id;
      next();
    } catch (error) { next(error); }
  };
}
