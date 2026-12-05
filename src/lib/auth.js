/**
 * Dashboard login. One password (DASHBOARD_PASSWORD in Vercel), a signed cookie
 * that lasts 90 days. Uses Web Crypto so it runs in middleware (edge) and in
 * route handlers alike.
 *
 * Crons and scripts skip the login with the existing CRON_SECRET bearer header.
 */

export const COOKIE_NAME = 'bf_session';
export const SESSION_DAYS = 90;

function secret() {
  // The password plus the cron secret, so changing the password logs every
  // device out.
  return `${process.env.DASHBOARD_PASSWORD || ''}::${process.env.CRON_SECRET || ''}`;
}

function toHex(buf) {
  return [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, '0')).join('');
}

async function hmac(message) {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey('raw', enc.encode(secret()), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return toHex(await crypto.subtle.sign('HMAC', key, enc.encode(message)));
}

function safeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

export function passwordConfigured() {
  return !!process.env.DASHBOARD_PASSWORD;
}

export function passwordMatches(input) {
  if (!passwordConfigured()) return false;
  return safeEqual(String(input || ''), String(process.env.DASHBOARD_PASSWORD));
}

export async function createSessionToken() {
  const expires = Date.now() + SESSION_DAYS * 24 * 60 * 60 * 1000;
  const payload = `v1.${expires}`;
  return `${payload}.${await hmac(payload)}`;
}

export async function verifySessionToken(token) {
  if (!token || !passwordConfigured()) return false;
  const parts = String(token).split('.');
  if (parts.length !== 3 || parts[0] !== 'v1') return false;
  const expires = Number(parts[1]);
  if (!Number.isFinite(expires) || expires < Date.now()) return false;
  const expected = await hmac(`${parts[0]}.${parts[1]}`);
  return safeEqual(parts[2], expected);
}

export function hasCronBearer(request) {
  const header = request.headers.get('authorization') || '';
  return !!process.env.CRON_SECRET && header === `Bearer ${process.env.CRON_SECRET}`;
}
