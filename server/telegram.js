// Telegram Bot API integration using native fetch (no npm package required).
// Set TELEGRAM_BOT_TOKEN in .env.  Users register by sending /start to the bot.

const BASE = token => `https://api.telegram.org/bot${token}`;

export function createTelegramBot(token, { onChatId } = {}) {
  if (!token) return null;

  let offset = 0;
  let polling = false;

  async function call(method, body = {}) {
    const res = await fetch(`${BASE(token)}/${method}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(15000),
    });
    const data = await res.json();
    if (!data.ok) throw Object.assign(new Error(data.description || 'Telegram error'), { code: data.error_code });
    return data.result;
  }

  async function send(chatId, text) {
    if (!chatId || !token) return;
    return call('sendMessage', { chat_id: chatId, text, parse_mode: 'HTML' });
  }

  async function pollOnce() {
    let updates;
    try {
      updates = await call('getUpdates', { offset, timeout: 10, allowed_updates: ['message'] });
    } catch (e) {
      console.warn('Telegram poll error:', e.message);
      return;
    }
    for (const update of updates) {
      offset = update.update_id + 1;
      const msg = update.message;
      if (!msg?.text || !msg.chat?.id) continue;
      if (msg.text.startsWith('/start')) {
        const chatId = msg.chat.id;
        const name = msg.chat.first_name || msg.chat.username || 'there';
        try {
          if (onChatId) await onChatId(chatId, msg.text.slice(7).trim());
          await send(chatId, `👋 Hi <b>${name}</b>! Voltron will send your automated booking codes here.\n\nReturn to the Bookings page and click <b>Connect Telegram</b> to link this chat to your account.`);
        } catch (e) {
          console.warn('Telegram /start handler failed:', e.message);
        }
      }
    }
  }

  function startPolling() {
    if (polling) return;
    polling = true;
    (async function loop() {
      while (polling) {
        await pollOnce();
        await new Promise(r => setTimeout(r, 1000));
      }
    })().catch(e => { console.warn('Telegram polling stopped:', e.message); polling = false; });
  }

  function stopPolling() { polling = false; }

  return { send, startPolling, stopPolling, call };
}

export function formatBookingMessage(booking) {
  const legs = Array.isArray(booking.selections) ? booking.selections : [];
  const combined = legs.reduce((acc, s) => acc * (s.odds ?? 1), 1);
  const until = new Date(booking.expires_at).toLocaleString('en-GB',
    { timeZone: 'Africa/Lagos', dateStyle: 'short', timeStyle: 'short' });
  const lines = [
    `🎯 <b>Voltron · ${booking.kind === 'live' ? 'Live' : 'Pre-match'} Acca (${legs.length} legs)</b>`,
    '',
    ...legs.map((s, i) => `${i + 1}. <b>${s.home} vs ${s.away}</b>\n   ${s.label} · ${s.probability.toFixed(1)}% estimate`),
    '',
    `📋 <b>Booking code:</b> <code>${booking.code}</code>`,
    `💰 <b>Suggested stake:</b> ₦${(booking.stake / 100).toFixed(2)}`,
    `📊 <b>Combined odds:</b> ${combined.toFixed(2)}`,
    `⏰ <b>Review by:</b> ${until} WAT`,
    '',
    ...(booking.stakeAttempt ? [
      booking.stakeAttempt.state === 'awaiting_confirmation'
        ? '🟡 Auto-staking (confirm mode): stake sized from your Accounting page. Approve it in Voltron, then place it in SportyBet.'
        : booking.stakeAttempt.state === 'dry_run'
          ? '🧪 Auto-staking dry-run: simulated stake recorded, no money moved.'
          : '⛔ Auto-staking blocked by a limit check. See Voltron for details.',
      '',
    ] : []),
    '⚠️ No bet is placed automatically. Load the code into SportyBet.',
  ];
  return lines.join('\n');
}
