// Small helpers shared by the server parts.
import crypto from 'node:crypto';

export const VERSION = '0.2.0';
export const MINUTE = 60_000;
export const HOUR = 60 * MINUTE;
export const DAY = 24 * HOUR;

export const randomToken = (bytes = 32) => crypto.randomBytes(bytes).toString('base64url');
export const sha256 = (value) => crypto.createHash('sha256').update(value).digest('hex');
export const sha256Base64Url = (value) => crypto.createHash('sha256').update(value).digest('base64url');

// Compares two strings without leaking where they differ.
export function safeEqual(a, b) {
  const left = crypto.createHash('sha256').update(String(a)).digest();
  const right = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(left, right);
}

export const hmac = (key, value) => crypto.createHmac('sha256', key).update(value).digest('base64url');

export const escapeHtml = (value) => String(value ?? '').replace(/[&<>"']/g, (c) => (
  { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

// Every response is { status, headers: [[name, value], ...], body }.
const SECURITY_HEADERS = [
  ['cache-control', 'no-store'],
  ['x-content-type-options', 'nosniff'],
];
const NO_REFERRER = ['referrer-policy', 'no-referrer'];

export function json(status, body, headers = []) {
  return { status, headers: [['content-type', 'application/json; charset=utf-8'], ...SECURITY_HEADERS, NO_REFERRER, ...headers], body: JSON.stringify(body) };
}

export function html(status, body, headers = []) {
  return {
    status,
    headers: [
      ['content-type', 'text/html; charset=utf-8'],
      // Pages have no scripts from elsewhere and may not be framed (click-jacking).
      ['content-security-policy', "default-src 'none'; style-src 'unsafe-inline'; img-src 'self' https: data:; form-action *; frame-ancestors 'none'; base-uri 'none'"],
      ['x-frame-options', 'DENY'],
      // Not "no-referrer": with that, a browser hides the origin of our own forms (Origin: null).
      ['referrer-policy', 'same-origin'],
      ...SECURITY_HEADERS, ...headers,
    ],
    body,
  };
}

export const redirect = (location, headers = []) => ({ status: 302, headers: [['location', location], ...SECURITY_HEADERS, NO_REFERRER, ...headers], body: '' });
export const empty = (status, headers = []) => ({ status, headers: [...SECURITY_HEADERS, NO_REFERRER, ...headers], body: '' });

// Reads a form body or a JSON body into a flat object of strings.
export function readParams(request) {
  const type = (request.headers['content-type'] ?? '').toLowerCase();
  const text = request.body?.length ? request.body.toString('utf8') : '';
  if (type.includes('application/json')) {
    try {
      const parsed = JSON.parse(text);
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
    } catch { return {}; }
  }
  return paramsToObject(new URLSearchParams(text));
}

// A repeated form field (check boxes) becomes an array.
export function paramsToObject(params) {
  const out = {};
  for (const [key, value] of params) {
    if (key in out) out[key] = [].concat(out[key], value);
    else out[key] = value;
  }
  return out;
}

export function parseCookies(header = '') {
  const out = {};
  for (const part of header.split(';')) {
    const at = part.indexOf('=');
    if (at > 0) out[part.slice(0, at).trim()] = part.slice(at + 1).trim();
  }
  return out;
}

// One key per caller for the limits. A home has a whole IPv6 /64, so its first half counts.
// Null: the caller is not known (a local call, or the user's own tunnel); then only the total limits hold,
// because one stranger behind the same tunnel must not lock out the owner.
export function callerKey(ip) {
  const text = String(ip ?? '').replace(/^::ffff:(?=\d+\.)/i, '');
  if (!text || text === '::1' || text.startsWith('127.')) return null;
  if (!text.includes(':')) return text;
  const [left, right] = text.split('::').map((part) => part.split(':').filter(Boolean));
  const groups = right ? [...left, ...Array(Math.max(0, 8 - left.length - right.length)).fill('0'), ...right] : left;
  // One home or one office has a /56 or a /48 of IPv6 addresses: the first three groups count as one caller.
  return groups.slice(0, 3).map((group) => group.toLowerCase().replace(/^0+(?=.)/, '')).join(':');
}

const MAX_KEYS = 10_000; // strangers choose the keys, so the memory for them has a limit
// A sliding-window counter: allow(key) is false once `max` events happened inside `windowMs`.
export function rateLimiter(max, windowMs, clock = Date.now) {
  const events = new Map();
  return {
    clear(key) { events.delete(key); },
    allow(key) {
      const since = clock() - windowMs;
      if (events.size >= MAX_KEYS && !events.has(key)) {
        for (const [old, list] of events) if (list.at(-1) <= since) events.delete(old);
        if (events.size >= MAX_KEYS) events.delete(events.keys().next().value);
      }
      const list = (events.get(key) ?? []).filter((at) => at > since);
      if (list.length >= max) { events.set(key, list); return false; }
      list.push(clock());
      events.set(key, list);
      return true;
    },
    count(key) {
      const since = clock() - windowMs;
      return (events.get(key) ?? []).filter((at) => at > since).length;
    },
  };
}
