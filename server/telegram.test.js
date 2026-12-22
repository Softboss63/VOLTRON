import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { BOT_PROFILE, createTelegramBot, formatBookingMessage,
  formatSettlementMessage, formatKillSwitchMessage, webhookSecretFor } from './telegram.js';
import { settlePendingBookings } from './automation.js';

test('bot is named Voltron and its description matches the site', () => {
  const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
  assert.match(html, /Voltron — Match intelligence/);
  assert.equal(BOT_PROFILE.name, 'Voltron');
  assert.match(BOT_PROFILE.description, /^Voltron — Match intelligence\./);
  assert.match(BOT_PROFILE.description, /Daily soccer and basketball predictions/);
  assert.match(BOT_PROFILE.shortDescription, /Voltron daily soccer and basketball predictions/);
  assert.ok(BOT_PROFILE.description.length <= 512, 'Telegram description limit');
  assert.ok(BOT_PROFILE.shortDescription.length <= 120, 'Telegram short description limit');
});

test('configure sets name, descriptions and a secret webhook', async () => {
  const calls = [];
  const original = globalThis.fetch;
  globalThis.fetch = async (url, options) => {
    calls.push({ method: String(url).split('/').at(-1), body: JSON.parse(options.body) });
    return { json: async () => ({ ok: true, result: true }) };
  };
  try {
    const bot = createTelegramBot('test-token', { onChatId: async () => true });
    await bot.configure({ webhookUrl: 'https://voltron.example/api/telegram/webhook' });
    assert.deepEqual(calls.map(c => c.method),
      ['setMyName', 'setMyShortDescription', 'setMyDescription', 'setMyCommands', 'setWebhook']);
    assert.equal(calls[0].body.name, 'Voltron');
    assert.equal(calls[4].body.secret_token, webhookSecretFor('test-token'));
    assert.ok(!JSON.stringify(calls).includes('test-token'), 'token never sent in a body');

    // /start with an account payload links the chat and confirms in Telegram.
    calls.length = 0;
    const linked = await bot.handleUpdate({ message: {
      text: '/start 123e4567-e89b-12d3-a456-426614174000',
      chat: { id: 42, first_name: 'Frankin' } } });
    assert.equal(linked, true);
    assert.equal(calls[0].method, 'sendMessage');
    assert.match(calls[0].body.text, /ticket updates here/);
  } finally { globalThis.fetch = original; }
});

test('ticket updates cover booking, won, lost and the kill switch', () => {
  const booked = formatBookingMessage({
    kind: 'prematch', code: 'ABC123', stake: 500000,
    expires_at: '2026-12-17T20:00:00Z',
    selections: [{ home: 'A', away: 'B', label: 'Home or draw', probability: 80, odds: 3.2 }],
    stakeAttempt: { state: 'awaiting_confirmation' },
  });
  assert.match(booked, /ABC123/);
  assert.match(booked, /shareCode=ABC123/);
  assert.match(booked, /place it yourself/);
  assert.match(formatSettlementMessage({ code: 'ABC123', stake: 500000, result: 'won', kind: 'live' }), /ticket won/);
  assert.match(formatSettlementMessage({ code: 'ABC123', stake: 500000, result: 'lost' }), /3 losses in a row/);
  assert.match(formatKillSwitchMessage(Date.parse('2026-12-17T23:00:00Z')), /resumes by itself/);
});

test('settlement pops a Telegram update to the linked chat only', async () => {
  const sent = [];
  const db = { async execute(sql) {
    if (sql.startsWith('SELECT id')) return [[
      { id: 1, account_id: 'owner', code: 'WONCODE', stake: 5000, kind: 'prematch' },
      { id: 2, account_id: 'quiet', code: 'LOSTCODE', stake: 5000, kind: 'live' },
    ]];
    if (sql.includes('telegram_chat_id')) return [[{ telegram_chat_id: 99 }]];
    return [{ affectedRows: 1 }];
  } };
  const booking = { check: async code => ({ status: code === 'WONCODE' ? 'won' : 'lost' }) };
  const telegram = { send: async (chatId, text) => sent.push({ chatId, text }) };
  assert.equal(await settlePendingBookings(db, booking, { telegram }), 2);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(sent.length, 2);
  assert.ok(sent.every(s => s.chatId === 99));
  assert.match(sent[0].text, /WONCODE/);
  assert.match(sent[1].text, /LOSTCODE/);
});

test('telegram link payload is signed, expiring, and never the bare account id', async () => {
  const { telegramLinkPayload, verifyTelegramLinkPayload } = await import('./telegram.js');
  const account = '123e4567-e89b-12d3-a456-426614174000';
  const now = Date.parse('2026-12-22T07:00:00Z');
  const payload = telegramLinkPayload('dummy-token', account, now);
  assert.ok(payload.length <= 64);
  assert.ok(!payload.includes(account));
  assert.equal(verifyTelegramLinkPayload('dummy-token', payload, now + 60000), account);
  assert.equal(verifyTelegramLinkPayload('dummy-token', payload, now + 16 * 60000), null, 'expired');
  assert.equal(verifyTelegramLinkPayload('other-token', payload, now), null, 'wrong key');
  assert.equal(verifyTelegramLinkPayload('dummy-token', account, now), null, 'bare UUID rejected');
  const tampered = payload.slice(0, -1) + (payload.endsWith('A') ? 'B' : 'A');
  assert.equal(verifyTelegramLinkPayload('dummy-token', tampered, now), null, 'tampered');
});
