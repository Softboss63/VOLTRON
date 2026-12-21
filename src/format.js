// One money format and one date format for the whole app. Kobo only shows
// when it's actually there — ₦1,000, not ₦1000.00 — and seconds only show
// on the Trader's boundary clock, where they mean something.
export const money = kobo => {
  const naira = Number(kobo || 0) / 100;
  const whole = Number.isInteger(naira);
  return (naira < 0 ? '−₦' : '₦') + Math.abs(naira).toLocaleString('en-NG',
    { minimumFractionDigits: whole ? 0 : 2, maximumFractionDigits: 2 });
};
export const signedMoney = kobo => (Number(kobo) > 0 ? '+' : '') + money(kobo);
export const netClass = kobo => Number(kobo) > 0 ? 'net-up' : Number(kobo) < 0 ? 'net-down' : '';

const lagos = options => new Intl.DateTimeFormat('en-GB', { timeZone: 'Africa/Lagos', ...options });
// "21 Dec, 21:00 WAT"
export const dateTime = value => value
  ? lagos({ day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', hour12: false }).format(new Date(value)) + ' WAT'
  : '—';
// "21 Dec 2026" — accepts ISO dates and timestamps alike.
export const dateOnly = value => {
  if (!value) return '—';
  const parsed = /^\d{4}-\d{2}-\d{2}$/.test(value) ? new Date(value + 'T12:00:00Z') : new Date(value);
  return Number.isNaN(+parsed) ? String(value)
    : lagos({ day: 'numeric', month: 'short', year: 'numeric' }).format(parsed);
};
// "2 days ago", never "3197 minutes ago".
export const ago = minutes => {
  const m = Math.max(0, Math.round(Number(minutes) || 0));
  if (m < 60) return `${m} minute${m === 1 ? '' : 's'} ago`;
  if (m < 1440) { const h = Math.round(m / 60); return `${h} hour${h === 1 ? '' : 's'} ago`; }
  const d = Math.round(m / 1440); return `${d} day${d === 1 ? '' : 's'} ago`;
};
// Server messages can carry plumbing the reader can't act on. Keep the
// fact, drop the env vars, vendor slugs, quotas and doubled full stops.
export const plainCopy = text => String(text || '')
  .replace(/\s*\(`?[A-Z][A-Z0-9]*_[A-Z0-9_]+`?\)/g, '')
  .replace(/\b[A-Z][A-Z0-9]*_[A-Z0-9_]+\b/g, 'the server setting')
  .replace(/pinnacle\+30/gi, 'a reference bookmaker')
  .replace(/,?\s*p=[\d.]+/g, '')
  .replace(/\s*\(docs\/[\w.-]+\)/g, '')
  .replace(/(\d+)\s+minutes ago/g, (_, n) => ago(Number(n)))
  .replace(/\b1 headlines\b/g, '1 headline')
  .replace(/\.\s*\)\./g, '.)')
  .replace(/\.\./g, '.')
  .replace(/^basketball unavailable\.?$/i, 'Basketball isn’t available right now.')
  .trim();
