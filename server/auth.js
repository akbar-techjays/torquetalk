// Signed-cookie sessions for employees. No session store: the cookie carries the employee id and expiry, signed with HMAC.
import crypto from 'node:crypto';
import fs from 'node:fs';

const COOKIE = 'tt_session';
const TTL_MS = 14 * 60 * 60 * 1000; // one long shift

export function loadSecret(file) {
  if (process.env.SESSION_SECRET) return process.env.SESSION_SECRET;
  try { return fs.readFileSync(file, 'utf8').trim(); } catch { /* first run */ }
  const s = crypto.randomBytes(32).toString('hex');
  try { fs.writeFileSync(file, s, { mode: 0o600 }); } catch { /* read-only disk: sessions end on restart */ }
  return s;
}

export function parseCookies(header = '') {
  return Object.fromEntries(header.split(';').map((p) => p.trim().split('=')).filter(([k, v]) => k && v).map(([k, ...v]) => [k, decodeURIComponent(v.join('='))]));
}

export function makeAuth(secret) {
  const sign = (payload) => crypto.createHmac('sha256', secret).update(payload).digest('base64url');

  function issue(res, employeeId, secure) {
    const payload = `${employeeId}.${Date.now() + TTL_MS}`;
    const token = `${payload}.${sign(payload)}`;
    res.setHeader('Set-Cookie', `${COOKIE}=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${TTL_MS / 1000}${secure ? '; Secure' : ''}`);
  }

  function clear(res) {
    res.setHeader('Set-Cookie', `${COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`);
  }

  /** Returns the employee id from a request's cookie, or null. */
  function verify(cookieHeader) {
    const token = parseCookies(cookieHeader)[COOKIE];
    if (!token) return null;
    const i = token.lastIndexOf('.');
    const payload = token.slice(0, i);
    const sig = token.slice(i + 1);
    const good = sign(payload);
    if (sig.length !== good.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(good))) return null;
    const [id, exp] = payload.split('.');
    return Number(exp) > Date.now() ? id : null;
  }

  return { issue, clear, verify };
}

/** Very small brute-force guard for PIN logins: only wrong PINs count. */
export function loginLimiter({ max = 6, windowMs = 60_000 } = {}) {
  const fails = new Map();
  const recent = (key) => (fails.get(key) || []).filter((t) => Date.now() - t < windowMs);
  return {
    allowed: (key) => recent(key).length < max,
    failed: (key) => fails.set(key, [...recent(key), Date.now()]),
  };
}
