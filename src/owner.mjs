// The public address can be opened by anyone, so the pages that give access ask for the
// owner code. The setup command shows it once on the Mac. Only a salted hash is stored.
import crypto from 'node:crypto';
import { promisify } from 'node:util';
import { hmac, safeEqual, DAY } from './util.mjs';

const ALPHABET = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ'; // no 0/O, 1/I: easy to type on a phone
export const OWNER_COOKIE = 'ac_owner';
const COOKIE_DAYS = 30;

export function newOwnerCode() {
  const bytes = crypto.randomBytes(12);
  const chars = [...bytes].map((byte) => ALPHABET[byte % 32]); // 12 x 5 bits = 60 bits
  return `${chars.slice(0, 4).join('')}-${chars.slice(4, 8).join('')}-${chars.slice(8).join('')}`;
}

const normalize = (code) => String(code ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '');
const derive = (code, salt) => crypto.scryptSync(normalize(code), Buffer.from(salt, 'base64url'), 32).toString('base64url');

export function hashOwnerCode(code) {
  const salt = crypto.randomBytes(16).toString('base64url');
  return { salt, hash: derive(code, salt) };
}

// Not the Sync form: strangers can send codes too, and the server must not stand still for each one.
const scrypt = promisify(crypto.scrypt);
export async function ownerCodeMatches(stored, input) {
  if (!stored?.salt || !stored?.hash || normalize(input).length < 8) return false;
  const derived = await scrypt(normalize(input), Buffer.from(stored.salt, 'base64url'), 32);
  return safeEqual(derived.toString('base64url'), stored.hash);
}

// The cookie only saves typing the code again for each message; it never allows an assistant.
// The cookie is tied to the current owner code: a new code ends every old cookie.
const cookieSignature = (key, expiresAt, stored) => hmac(key, `owner.${expiresAt}.${stored.hash}`);

export function ownerCookie(key, stored, clock, secure) {
  const expiresAt = clock() + COOKIE_DAYS * DAY;
  const value = `${expiresAt}.${cookieSignature(key, expiresAt, stored)}`;
  return `${OWNER_COOKIE}=${value}; Path=/; Max-Age=${COOKIE_DAYS * 86400}; HttpOnly; SameSite=Lax${secure ? '; Secure' : ''}`;
}

export function ownerCookieValid(key, stored, value, clock) {
  if (!stored?.hash) return false;
  const [expiresAt, signature] = String(value ?? '').split('.');
  if (!/^\d+$/.test(expiresAt ?? '') || Number(expiresAt) < clock()) return false;
  return safeEqual(signature ?? '', cookieSignature(key, expiresAt, stored));
}
