// Small helpers shared by all readers: errors, paging, dates and handles.

export class AppleError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'AppleError';
    this.code = code;
  }
}

const invalid = (message) => new AppleError('invalid_arguments', message);

export function pageArgs({ limit = 50, offset = 0 } = {}) {
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw invalid('limit must be a whole number from 1 to 100.');
  if (!Number.isSafeInteger(offset) || offset < 0) throw invalid('offset must be a whole number, 0 or more.');
  return { limit, offset };
}

// `rows` holds the requested page and, when there is more, at least one extra row.
export function pageOf(rows, { limit, offset }, extra = {}) {
  const hasMore = rows.length > limit;
  return { data: rows.slice(0, limit), offset, nextOffset: hasMore ? offset + limit : null, hasMore, ...extra };
}

// For short lists that are fully in memory.
export function pageOfAll(all, page, extra = {}) {
  return pageOf(all.slice(page.offset), page, { total: all.length, ...extra });
}

export function requireText(value, name) {
  if (typeof value !== 'string' || value.trim() === '') throw invalid(`${name} must be a text that is not empty.`);
  return value;
}

// Case-insensitive "contains". NFC makes composed and decomposed accents equal.
const fold = (text) => String(text ?? '').normalize('NFC').toLowerCase();
export function matcher(query) {
  const wanted = fold(query);
  return (text) => fold(text).includes(wanted);
}

// Dates. Apple counts from 2001-01-01 UTC. SQL converts every stored form to
// whole milliseconds since then ("Apple ms"), because nanosecond values are too
// large for a JavaScript number.
const APPLE_EPOCH_MS = Date.UTC(2001, 0, 1);

// Messages: nanoseconds on current macOS, seconds in very old rows.
export const messageMsSql = (col) => `(CASE WHEN ${col} > 1000000000000 THEN ${col} / 1000000 ELSE ${col} * 1000 END)`;
// Core Data (Contacts, Notes, Reminders): seconds, with a fraction.
export const coreDataMsSql = (col) => `CAST(ROUND(${col} * 1000) AS INTEGER)`;

export const appleMsToIso = (ms) => (ms === null || ms === undefined ? null : new Date(ms + APPLE_EPOCH_MS).toISOString());

export function isoToAppleMs(value, name) {
  const ms = typeof value === 'string' && /^\d{4}-\d{2}-\d{2}/.test(value) ? Date.parse(value) : NaN;
  if (!Number.isFinite(ms)) throw invalid(`${name} must be an ISO date, for example 2026-01-31T09:00:00Z.`);
  return ms - APPLE_EPOCH_MS;
}

// One key per phone number or email address, so that "+1 (555) 010-0001" and
// "5550100001" are the same person. Sender names such as "MYBANK" stay as text.
export const digitsOf = (text) => String(text ?? '').replace(/\D/g, '');
export const isPhone = (value) => /^[+\d\s().\-\u2010-\u2013]+$/.test(value) && /\d/.test(value);

// Calling codes of the regions where a local number is certain: the code, then the local digits without one leading 0.
const CALLING_CODES = {
  GB: 44, IE: 353, FR: 33, DE: 49, IT: 39, ES: 34, PT: 351, NL: 31, BE: 32, LU: 352, CH: 41, AT: 43, DK: 45, SE: 46, NO: 47,
  FI: 358, IS: 354, PL: 48, CZ: 420, SK: 421, RO: 40, BG: 359, GR: 30, TR: 90, UA: 380, IL: 972, AE: 971, SA: 966, EG: 20, ZA: 27,
  NG: 234, KE: 254, IN: 91, PK: 92, BD: 880, LK: 94, CN: 86, HK: 852, TW: 886, JP: 81, KR: 82, SG: 65, MY: 60, TH: 66, VN: 84,
  PH: 63, ID: 62, AU: 61, NZ: 64, BR: 55, AR: 54, CL: 56, CO: 57, PE: 51,
};
export const isNorthAmerica = (region) => region === 'US' || region === 'CA';

// The calling code at the start of a full number: zones 1 and 7 have one digit, the codes below two, all others three.
const TWO_DIGITS = new Set('20 27 30 31 32 33 34 36 39 40 41 43 44 45 46 47 48 49 51 52 53 54 55 56 57 58 60 61 62 63 64 65 66 81 82 84 86 90 91 92 93 94 95 98'.split(' '));
const callingCode = (digits) => digits.slice(0, /^[17]/.test(digits) ? 1 : TWO_DIGITS.has(digits.slice(0, 2)) ? 2 : 3);

// Countries whose full numbers can start with 0: Italy, San Marino, Vatican, Ivory Coast, Benin, Gabon, Congo.
const KEEPS_ZERO = new Set(['39', '378', '379', '225', '229', '241', '242']);

// The digits of a number written with its country code, after `skip` digits of "00". In "+44 (0)7700 900123" the "(0)"
// is the prefix for calls inside the country and goes away. A "(0)" in another place is not clear: null.
function international(text, skip) {
  const parts = text.split(/\(\s*0\s*\)/);
  const digits = digitsOf(parts.join('')).slice(skip);
  if (parts.length === 1) return digits;
  const code = callingCode(digits);
  if (parts.length > 2 || digitsOf(parts[0]).slice(skip) !== code) return null;
  return KEEPS_ZERO.has(code) ? digitsOf(text).slice(skip) : digits;
}

// The full number "+<digits>" when it is certain, else null. The same local digits are another person in
// another country, so without a known region (the ISO country code of this Mac) a local number stays unknown.
export function fullNumber(value, region) {
  const text = String(value ?? '').trim();
  if (!isPhone(text)) return null;
  const digits = digitsOf(text);
  const plus = /^\D*\+/.test(text); // also "(+39) 347 ..."
  let full = '';
  if (plus || digits.startsWith('00')) full = international(text, plus ? 0 : 2) ?? '';
  else if (isNorthAmerica(region)) full = /^1?[2-9]\d{9}$/.test(digits) ? `1${digits.slice(-10)}` : '';
  else if (Object.hasOwn(CALLING_CODES, region ?? '')) full = CALLING_CODES[region] + (region === 'IT' ? digits : digits.replace(/^0/, '')); // Italy keeps the 0
  return /^[1-9]\d{7,14}$/.test(full) ? `+${full}` : null; // a short code such as 40404 is not a full number
}

// The region in a macOS locale: "it_IT" gives IT. When "@rg=" names another region the two disagree, so none is certain.
export function regionOf(locale) {
  const region = /^[A-Za-z]+(?:-[A-Za-z]+)?_([A-Z]{2})(?![A-Za-z])/.exec(locale)?.[1];
  const other = /[@;]rg=([a-z]{2})/i.exec(locale)?.[1].toUpperCase();
  return region && (!other || other === region) ? region : undefined;
}

// For a send and for the name on the approval page the person must be exactly the same: the full number,
// or the same address. A local number of an unknown country is equal only to the same local digits.
export function exactPerson(value, region) {
  const text = String(value ?? '').trim();
  return fullNumber(text, region) ?? (isPhone(text) ? digitsOf(text) : text.toLowerCase());
}

// For reading: two full numbers are the same person only when all digits are equal.
// A number whose country is not known is found by its last 10 digits.
export function samePerson(a, b, region) {
  const [first, second] = [fullNumber(a, region), fullNumber(b, region)];
  return first && second ? first === second : handleKey(a) === handleKey(b);
}

export function handleKey(handle) {
  const text = String(handle ?? '').trim();
  return isPhone(text) ? digitsOf(text).slice(-10) : text.toLowerCase();
}
