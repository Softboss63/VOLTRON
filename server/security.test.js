import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import request from 'supertest';
import { secureApp, apiError } from './security.js';
import { authRouter, requireUser } from './auth.js';

function setup(pool = {}) {
  const app = express();
  secureApp(app);
  app.use(express.json({ limit: '32kb' }));
  app.use('/api/auth', authRouter(pool));
  app.get('/api/private', requireUser(pool), (req, res) => res.json(req.user));
  app.post('/api/write', (_req, res) => res.sendStatus(204));
  app.get('/api/error', () => { throw new Error('internal database detail'); });
  app.get('*', (_req, res) => res.send('frontend'));
  app.use(apiError);
  return request(app);
}

test('protect private paths and apply browser headers before frontend fallback', async () => {
  const client = setup();
  for (const path of ['/.env', '/.env.local', '/.git/config', '/server/data/slips.json', '/backup.sql']) {
    await client.get(path).expect(404);
  }
  const { headers } = await client.get('/').expect(200);
  assert.equal(headers['x-powered-by'], undefined);
  assert.equal(headers['x-content-type-options'], 'nosniff');
  assert.match(headers['content-security-policy'], /frame-ancestors 'self'/);
  assert.doesNotMatch(headers['content-security-policy'], /script-src [^;]*unsafe-inline/);
});

test('require same-origin JSON writes and keep sensitive errors private', async () => {
  const client = setup();
  await client.post('/api/write').set('Origin', 'https://other.invalid').send({}).expect(403);
  await client.post('/api/write').send('text').expect(415);
  await client.post('/api/write').set('Host', 'localhost:4001').set('Origin', 'http://localhost:4001').send({}).expect(204);
  await client.post('/api/write').type('json').send('{"test":').expect(400, { error: 'Invalid JSON.' });
  const response = await client.get('/api/error').expect(500);
  assert.doesNotMatch(response.text, /internal database detail/);
  assert.equal(response.headers['cache-control'], 'no-store');
});

test('both current-user and protected routes require an unexpired hashed session', async () => {
  const token = 'b'.repeat(64);
  let queries = 0;
  const client = setup({ execute: async (sql, params) => {
    assert.match(sql, /s.created_at > TIMESTAMPADD/);
    assert.equal(params[1], -604800);
    assert.notEqual(params[0], token);
    queries++;
    return [[]];
  } });
  await client.get('/api/private').set('X-Slip-ID', 'browser-id').expect(401);
  const cookie = 'voltron_session=' + token;
  await client.get('/api/private').set('Cookie', cookie).expect(401);
  await client.get('/api/auth/me').set('Cookie', cookie).expect(200, { user: null });
  assert.equal(queries, 2);
});

test('signup issues a bounded HttpOnly cookie without importing browser-selected records', async () => {
  const queries = [];
  const client = setup({ execute: async sql => { queries.push(sql); return [[]]; } });
  const result = await client.post('/api/auth/signup').send({
    email: 'test@example.invalid', password: 'example-only', legacySlipId: '00000000-0000-4000-8000-000000000001',
  }).expect(201);
  assert.equal(queries.length, 4); // user + session + expired-prune + session cap
  assert.match(queries[1], /INSERT INTO auth_sessions/);
  assert.match(result.headers['set-cookie'][0], /HttpOnly; SameSite=Lax; Max-Age=604800; Secure/);
});
