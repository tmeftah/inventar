import crypto from 'node:crypto';
import { config } from './config.js';
import { settings } from './db.js';

// ---- secret ---------------------------------------------------------------
let secret = config.secret;
if (!secret) {
  secret = settings.get('secret');
  if (!secret) {
    secret = crypto.randomBytes(32).toString('hex');
    settings.set('secret', secret);
  }
}

// ---- signed tokens (tiny JWT-like: base64url(payload).hmac) ----------------
function sign(data) {
  return crypto.createHmac('sha256', secret).update(data).digest('base64url');
}

export function makeToken(payload, ttlSeconds) {
  const body = Buffer.from(
    JSON.stringify({ ...payload, exp: Math.floor(Date.now() / 1000) + ttlSeconds })
  ).toString('base64url');
  return `${body}.${sign(body)}`;
}

export function readToken(token) {
  if (typeof token !== 'string') return null;
  const [body, mac] = token.split('.');
  if (!body || !mac) return null;
  const expected = sign(body);
  if (mac.length !== expected.length) return null;
  if (!crypto.timingSafeEqual(Buffer.from(mac), Buffer.from(expected))) return null;
  try {
    const payload = JSON.parse(Buffer.from(body, 'base64url').toString());
    if (!payload.exp || payload.exp < Date.now() / 1000) return null;
    return payload;
  } catch {
    return null;
  }
}

// ---- secrets hashing --------------------------------------------------------
export function hashSecret(plain) {
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(String(plain), salt, 32);
  return `${salt.toString('hex')}:${hash.toString('hex')}`;
}

export function verifySecret(plain, stored) {
  if (!stored) return false;
  const [saltHex, hashHex] = stored.split(':');
  const hash = crypto.scryptSync(String(plain), Buffer.from(saltHex, 'hex'), 32);
  return crypto.timingSafeEqual(hash, Buffer.from(hashHex, 'hex'));
}

function safeEqual(a, b) {
  const ha = crypto.createHash('sha256').update(String(a)).digest();
  const hb = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(ha, hb);
}

// ---- counter PIN ------------------------------------------------------------
if (!settings.get('counter_pin_hash')) {
  const pin = config.counterPin || '1234';
  settings.set('counter_pin_hash', hashSecret(pin));
  settings.set('pin_version', '1');
  if (!config.counterPin) {
    console.warn('[auth] COUNTER_PIN not set: counter PIN initialised to 1234, change it in the admin.');
  }
}

export function checkCounterPin(pin) {
  return verifySecret(pin, settings.get('counter_pin_hash'));
}

export function setCounterPin(pin) {
  settings.set('counter_pin_hash', hashSecret(pin));
  // Invalidate every phone session issued with the old PIN.
  settings.set('pin_version', Number(settings.get('pin_version', '1')) + 1);
}

export function checkAdminPassword(password) {
  if (!config.adminPassword) return false;
  return safeEqual(password, config.adminPassword);
}

// ---- brute-force protection (per IP, in memory) -------------------------------
const attempts = new Map();
const WINDOW_MS = 10 * 60 * 1000;
const MAX_FAILS = 10;

export function isBlocked(key) {
  const a = attempts.get(key);
  if (!a) return false;
  if (Date.now() - a.first > WINDOW_MS) {
    attempts.delete(key);
    return false;
  }
  return a.fails >= MAX_FAILS;
}

export function recordFail(key) {
  const a = attempts.get(key);
  if (!a || Date.now() - a.first > WINDOW_MS) attempts.set(key, { first: Date.now(), fails: 1 });
  else a.fails++;
}

export function clearFails(key) {
  attempts.delete(key);
}

// ---- fastify hooks ------------------------------------------------------------
const COUNTER_TTL = 60 * 60 * 24 * 30; // phones stay logged in for 30 days
const ADMIN_TTL = 60 * 60 * 12;

export function issueCounterToken() {
  return makeToken({ r: 'counter', pv: Number(settings.get('pin_version', '1')) }, COUNTER_TTL);
}

export function issueAdminToken() {
  return makeToken({ r: 'admin' }, ADMIN_TTL);
}

export const ADMIN_COOKIE = 'inv_admin';
export const ADMIN_COOKIE_MAX_AGE = ADMIN_TTL;

export async function requireCounter(req, reply) {
  const header = req.headers.authorization || '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : null;
  const p = readToken(token);
  if (!p || p.r !== 'counter' || p.pv !== Number(settings.get('pin_version', '1'))) {
    return reply.code(401).send({ error: 'unauthorized' });
  }
}

export async function requireAdmin(req, reply) {
  const p = readToken(req.cookies?.[ADMIN_COOKIE]);
  if (!p || p.r !== 'admin') return reply.code(401).send({ error: 'unauthorized' });
}
