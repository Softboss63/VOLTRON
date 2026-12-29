// Telegram Bot API integration using native fetch (no npm package required).
// Set TELEGRAM_BOT_TOKEN (and TELEGRAM_BOT_USERNAME) in the host environment —
// never in git or chat. Users link a chat through the Bookings page deep link,
// which sends /start with their account id; on Vercel that arrives by webhook,
// locally by polling.
import { createHash } from 'node:crypto';

// Bot profile, matching the site (index.html: "Voltron — Match intelligence",
// "Voltron daily soccer and basketball predictions.").
export const BOT_PROFILE = Object.freeze({
  name: 'Voltron',
  shortDescription: 'Voltron daily soccer and basketball predictions, with your ticket updates.',
  description: [
    'Voltron — Match intelligence.',
    'Daily soccer and basketball predictions, and your Voltron ticket updates as they happen: new booking codes with the stake sized from your Accounting page, won and lost results, and the automatic kill switch after 3 losses.',
    'No bet is placed for you. Voltron prepares and checks everything, and you place the stake in SportyBet yourself.',
  ].join('\n\n'),
});

export const webhookSecretFor = token =>
  createHash('sha256').update('voltron-telegram:' + token).digest('hex').slice(0, 48);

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
      await handleUpdate(update);
    }
  }

  async function handleUpdate(update) {
    const msg = update?.message;
    if (!msg?.text || !msg.chat?.id) return false;
    if (!msg.text.startsWith('/start')) return false;
    const chatId = msg.chat.id;
    const name = String(msg.chat.first_name || msg.chat.username || 'there').replace(/[<>&]/g, '');
    const payload = msg.text.slice(7).trim();
    try {
      const linked = payload && onChatId ? await onChatId(chatId, payload) : false;
      await send(chatId, linked
        ? `👋 Hi <b>${name}</b> — you're linked. Voltron will send your ticket updates here: new booking codes, won and lost results, and the kill switch if it trips.`
        : `👋 Hi <b>${name}</b>! Open Voltron's Bookings page and tap <b>Connect Telegram</b> so I know which account these ticket updates belong to.`);
      return Boolean(linked);
    } catch (e) {
      console.warn('Telegram /start handler failed:', e.message);
      return false;
    }
  }

  // Name the bot Voltron and set the site-matching descriptions, then point
  // Telegram at the webhook when a public URL is known (Vercel has no
  // long-running poller). Safe to run on every cold start; failures only warn.
  async function configure({ webhookUrl = null } = {}) {
    const steps = [
      ['setMyName', { name: BOT_PROFILE.name }],
      ['setMyShortDescription', { short_description: BOT_PROFILE.shortDescription }],
      ['setMyDescription', { description: BOT_PROFILE.description }],
      ['setMyCommands', { commands: [{ command: 'start', description: 'Link this chat to your Voltron account' }] }],
    ];
    if (webhookUrl) steps.push(['setWebhook', {
      url: webhookUrl, secret_token: webhookSecretFor(token), allowed_updates: ['message'],
    }]);
    for (const [method, body] of steps) {
      try { await call(method, body); }
      catch (e) { console.warn('Telegram', method, 'failed:', e.message); }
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

  return { send, startPolling, stopPolling, call, handleUpdate, configure };
}

// Telegram parse_mode HTML rejects raw <, > and & in dynamic text with a
// 400 ("can't parse entities"). Analysis reasons legitimately contain
// e.g. "EMA 9 < 21 < 50 downtrend stack", which silently killed every PUT
// signal drop on 2026-12-18. Escape every interpolated value.
export const escapeTelegramHtml = value => String(value ?? '')
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

export function formatBookingMessage(booking) {
  const legs = Array.isArray(booking.selections) ? booking.selections : [];
  const combined = legs.reduce((acc, s) => acc * (s.odds ?? 1), 1);
  const until = new Date(booking.expires_at).toLocaleString('en-GB',
    { timeZone: 'Africa/Lagos', dateStyle: 'short', timeStyle: 'short' });
  const lines = [
    `🎯 <b>Voltron · ${booking.kind === 'live' ? 'Live' : 'Pre-match'} Acca (${legs.length} legs)</b>`,
    '',
    ...legs.map((s, i) => `${i + 1}. <b>${escapeTelegramHtml(s.home)} vs ${escapeTelegramHtml(s.away)}</b>\n   ${escapeTelegramHtml(s.label)} · ${s.probability.toFixed(1)}% estimate`),
    '',
    `📋 <b>Booking code:</b> <code>${escapeTelegramHtml(booking.code)}</code>`,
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
    `🔗 <a href="https://www.sportybet.com/ng/?shareCode=${encodeURIComponent(booking.code)}">Open in SportyBet with the code loaded</a>`,
    '⚠️ No bet is placed automatically. Enter the stake and place it yourself.',
  ];
  return lines.join('\n');
}

const naira = kobo => '₦' + (Number(kobo || 0) / 100).toFixed(2);
const wat = value => new Date(value).toLocaleString('en-GB',
  { timeZone: 'Africa/Lagos', dateStyle: 'medium', timeStyle: 'short' });

export function formatSettlementMessage({ code, stake, result, kind }) {
  const won = result === 'won';
  return [
    `${won ? '✅' : '❌'} <b>Voltron ticket ${won ? 'won' : 'lost'}</b>`,
    '',
    `📋 <b>Booking code:</b> <code>${escapeTelegramHtml(code)}</code>`,
    kind ? `🎟️ ${kind === 'live' ? 'Live' : 'Pre-match'} ticket` : null,
    `💰 <b>Suggested stake:</b> ${naira(stake)}`,
    '',
    won ? 'Settled automatically from SportyBet. Nice one.'
      : 'Settled automatically from SportyBet. The kill switch trips by itself at 3 losses in a row.',
  ].filter(Boolean).join('\n');
}

export function formatKillSwitchMessage(until) {
  return [
    '🛑 <b>Voltron kill switch is on</b>',
    '',
    'That was 3 settled losses in a row, so Voltron is paused for the rest of the day — no new scans, tickets or staking.',
    `▶️ It resumes by itself at <b>${wat(until)} WAT</b>, with the loss streak reset.`,
  ].join('\n');
}

// A 1-minute signal has to carry its tier and its honest rate in the
// message itself, because the person reading it has seconds, not a page
// to check. Below-break-even tiers say so before the reasons, not after.
export function formatBinarySignalMessage({ pair, price, signal, regime, fundamentals, entryAt, expiresAt, delaySeconds }) {
  const call = signal.direction === 'CALL';
  const pct = signal.confidencePercent ?? signal.measured?.winRate ?? Math.round((signal.probability ?? 0.57) * 100);
  const tierEmoji = signal.indicator?.emoji || (signal.tier === 1 ? '🟢' : signal.tier === 2 ? '🟢🟡' : signal.tier === 3 ? '🟡' : '⚪');
  const colorName = signal.indicator?.colorName || '';
  const measured = signal.measured;
  const regimeLabel = signal.regimeLabel || regime?.label || signal.regime || null;
  const clock = value => new Date(value).toLocaleTimeString('en-GB',
    { timeZone: 'Africa/Lagos', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false });
  return [
    `${tierEmoji} <b>Voltron Binary Expert Trader · 1 minute</b>`,
    '',
    `<b>${escapeTelegramHtml(pair)}</b> · <b>${escapeTelegramHtml(signal.direction)}</b> ${call ? '⬆️' : '⬇️'} · ${tierEmoji} <b>Tier ${escapeTelegramHtml(signal.tier ?? '—')} ${escapeTelegramHtml(signal.tierName || '')}${colorName ? ` (${escapeTelegramHtml(colorName)})` : ''} · ${pct}% confidence</b>`,
    regimeLabel ? `Regime: <b>${escapeTelegramHtml(regimeLabel)}</b>${signal.regimeDirection ? ` (${escapeTelegramHtml(signal.regimeDirection)})` : ''} — context only, it doesn't gate the signal` : null,
    `Confidence (measured tier win rate): <b>${pct}%</b>${measured ? ` (this tier measured ${measured.winRate}% over ${Number(measured.n).toLocaleString('en-US')} backtested trades on Coinbase spot)` : ''}. Break-even at an 80% payout is 55.6%${signal.belowBreakEven ? ' — <b>this tier is below break-even at that payout</b>, so it needs roughly 85%+ payout or the 2-minute expiry to be worth taking' : ''}.`,
    (fundamentals || signal.fundamentals)?.contextLine ? `🌐 Fundamentals: <b>${escapeTelegramHtml((fundamentals || signal.fundamentals).contextLine)}</b> — context logged for A/B, it doesn't gate the signal` : null,
    `Entry reference: <b>${escapeTelegramHtml(price)}</b> (Coinbase spot close at the 5-minute boundary)`,
    entryAt ? `Entry: <b>${clock(entryAt)} WAT</b> · Expiry: <b>${clock(expiresAt)} WAT</b> (1 minute)` : `Expiry: <b>1 minute</b> (${clock(expiresAt)} WAT)`,
    delaySeconds != null ? `Act now if you're taking it — this went out ${delaySeconds}s after the boundary, and a 1-minute signal acted on a minute late measured 53.9% instead of 57.6%.` : null,
    '',
    ...(signal.reasons || []).filter(r => !r.startsWith('Fundamentals (')).map(r => `• ${escapeTelegramHtml(r)}`),
    '',
    'Pocket Option / Binomo: open the pair, set 1-minute expiry (2 minutes measured better for every tier, if your payout there is similar), and decide for yourself. OTC quotes can differ enough from spot to erase a 1-minute edge, binary trades can lose the full stake, and no trade is placed for you.',
  ].filter(Boolean).join('\n');
}

// Forex Telegram line (Franklin approved delivery 2026-12-29). Short and
// actionable: pair, direction, tier colour, RSI, the pair-and-tier
// measured rate with its below-break-even warning in plain sight, and an
// enter-by rule — the signal is already ~35-45s old when it lands, and
// entering a minute late measured 50.5-52.5% pooled, so late is skip.
// Sessions are never displayed.
export function formatForexSignalMessage({ pair, direction, tier, tierName,
    indicator, rsi, price, measured, belowBreakEven, ageSeconds }) {
  const call = direction === 'CALL';
  const emoji = indicator?.emoji || (tier === 1 ? '\u{1F7E2}' : tier === 2 ? '\u{1F7E2}\u{1F7E1}' : '\u{1F7E1}');
  const breakEvenPayout = measured?.winRate
    ? Math.ceil((100 / measured.winRate - 1) * 100) : null;
  return [
    `${emoji} <b>${escapeTelegramHtml(pair)} ${escapeTelegramHtml(direction)}</b> ${call ? '\u2B06\uFE0F' : '\u2B07\uFE0F'} \u00B7 Tier ${tier} ${escapeTelegramHtml(tierName)} \u00B7 RSI ${rsi} \u00B7 1 min`,
    `Measured: <b>${measured.winRate}%</b> over ${Number(measured.n).toLocaleString('en-US')} backtested trades (holdout ${measured.holdout}%)${belowBreakEven ? ` \u2014 <b>below the 55.6% break-even at 80% payout</b>; needs about ${breakEvenPayout}%+ payout on this pair to break even` : ' \u2014 above the 55.6% break-even at 80% payout'}.`,
    price != null ? `Reference ${escapeTelegramHtml(price)} at the boundary close. ` : '',
    `<b>Enter within ~15 seconds or skip it</b> \u2014 this signal is ${ageSeconds}s old; a minute-late entry measured 50.5-52.5%. Set 1-minute expiry. Spot quote: a Pocket Option OTC price can differ enough to flip this. No trade is placed for you.`,
  ].filter(Boolean).join('\n');
}
