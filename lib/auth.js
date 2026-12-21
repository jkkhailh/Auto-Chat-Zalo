const crypto = require('crypto');
const os = require('os');

// ---------------------------------------------------------------------------
// Password hashing (scrypt) — only the hash is ever stored
// ---------------------------------------------------------------------------

const SCRYPT_N = 16384;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const KEY_LEN = 32;
const MIN_PASSWORD_LENGTH = 8;

function scryptAsync(password, salt, n = SCRYPT_N, r = SCRYPT_R, p = SCRYPT_P) {
  return new Promise((resolve, reject) => {
    crypto.scrypt(password, salt, KEY_LEN, { N: n, r, p, maxmem: 64 * 1024 * 1024 }, (err, key) =>
      err ? reject(err) : resolve(key)
    );
  });
}

async function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const key = await scryptAsync(String(password).normalize('NFC'), salt);
  return `scrypt$${SCRYPT_N}$${SCRYPT_R}$${SCRYPT_P}$${salt.toString('base64')}$${key.toString('base64')}`;
}

async function verifyPassword(password, stored) {
  const parts = String(stored || '').split('$');
  if (parts.length !== 6 || parts[0] !== 'scrypt') return false;
  const [, n, r, p, saltB64, keyB64] = parts;
  try {
    const expected = Buffer.from(keyB64, 'base64');
    const key = await scryptAsync(
      String(password || '').normalize('NFC'),
      Buffer.from(saltB64, 'base64'),
      Number(n),
      Number(r),
      Number(p)
    );
    return key.length === expected.length && crypto.timingSafeEqual(key, expected);
  } catch {
    return false;
  }
}

function validateNewPassword(password) {
  const pw = String(password || '');
  if (pw.length < MIN_PASSWORD_LENGTH) {
    return `Mật khẩu phải có ít nhất ${MIN_PASSWORD_LENGTH} ký tự.`;
  }
  if (pw.length > 200) return 'Mật khẩu quá dài (tối đa 200 ký tự).';
  if (/^(.)\1+$/.test(pw) || /^(12345678|password|matkhau)/i.test(pw)) {
    return 'Mật khẩu quá dễ đoán, hãy chọn mật khẩu khác.';
  }
  return null;
}

// ---------------------------------------------------------------------------
// Sessions (in memory — restarting ZaloBot logs everyone out)
// ---------------------------------------------------------------------------

const COOKIE_NAME = 'zb_sid';
const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const sessions = new Map(); // sid -> { createdAt, lastSeen, ip }

function parseCookies(header) {
  const out = {};
  for (const part of String(header || '').split(';')) {
    const idx = part.indexOf('=');
    if (idx < 0) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    if (k) out[k] = v;
  }
  return out;
}

function createSession(ip) {
  const sid = crypto.randomBytes(32).toString('base64url');
  const now = Date.now();
  sessions.set(sid, { createdAt: now, lastSeen: now, ip });
  return sid;
}

function getSession(req) {
  const sid = parseCookies(req.headers.cookie)[COOKIE_NAME];
  if (!sid) return null;
  const s = sessions.get(sid);
  if (!s) return null;
  if (Date.now() - s.lastSeen > SESSION_TTL_MS) {
    sessions.delete(sid);
    return null;
  }
  s.lastSeen = Date.now();
  return { sid, ...s };
}

function destroySession(req) {
  const sid = parseCookies(req.headers.cookie)[COOKIE_NAME];
  if (sid) sessions.delete(sid);
}

function destroyAllSessions() {
  sessions.clear();
}

function sessionCookie(sid) {
  return `${COOKIE_NAME}=${sid}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${Math.floor(SESSION_TTL_MS / 1000)}`;
}

function clearCookie() {
  return `${COOKIE_NAME}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0`;
}

// ---------------------------------------------------------------------------
// Login brute-force protection
// ---------------------------------------------------------------------------

const MAX_FAILS = 5;
const LOCK_MS = 5 * 60 * 1000;
const failures = new Map(); // ip -> { count, lockedUntil }

function loginLockRemainingMs(ip) {
  const f = failures.get(ip);
  if (!f || !f.lockedUntil) return 0;
  const left = f.lockedUntil - Date.now();
  if (left <= 0) {
    failures.delete(ip);
    return 0;
  }
  return left;
}

function recordLoginFailure(ip) {
  const f = failures.get(ip) || { count: 0, lockedUntil: 0 };
  f.count += 1;
  if (f.count >= MAX_FAILS) {
    f.lockedUntil = Date.now() + LOCK_MS;
    f.count = 0;
  }
  failures.set(ip, f);
  return f;
}

function clearLoginFailures(ip) {
  failures.delete(ip);
}

// ---------------------------------------------------------------------------
// Network helpers
// ---------------------------------------------------------------------------

function normalizeIp(ip) {
  return String(ip || '').replace(/^::ffff:/i, '');
}

function isLoopbackIp(ip) {
  const a = normalizeIp(ip);
  return a === '127.0.0.1' || a === '::1' || a.startsWith('127.');
}

function isPrivateIPv4(ip) {
  const a = normalizeIp(ip);
  const m = a.match(/^(\d+)\.(\d+)\.(\d+)\.(\d+)$/);
  if (!m) return false;
  const [o1, o2] = [Number(m[1]), Number(m[2])];
  return o1 === 10 || (o1 === 172 && o2 >= 16 && o2 <= 31) || (o1 === 192 && o2 === 168);
}

/** Private IPv4 addresses of this machine (LAN interfaces only, never public IPs). */
function getLanAddresses() {
  const out = [];
  const ifaces = os.networkInterfaces();
  // Skip virtual adapters (WSL, Hyper-V, Docker, VirtualBox, VMware, VPN tunnels)
  const VIRTUAL_RE = /(vEthernet|WSL|Hyper-V|docker|VirtualBox|VMware|vboxnet|vmnet|br-|veth|tailscale|zerotier|tun|tap)/i;
  for (const [name, list] of Object.entries(ifaces)) {
    if (VIRTUAL_RE.test(name)) continue;
    for (const info of list || []) {
      const fam = typeof info.family === 'string' ? info.family : `IPv${info.family}`;
      if (fam === 'IPv4' && !info.internal && isPrivateIPv4(info.address)) out.push(info.address);
    }
  }
  return Array.from(new Set(out));
}

module.exports = {
  MIN_PASSWORD_LENGTH,
  hashPassword,
  verifyPassword,
  validateNewPassword,
  createSession,
  getSession,
  destroySession,
  destroyAllSessions,
  sessionCookie,
  clearCookie,
  loginLockRemainingMs,
  recordLoginFailure,
  clearLoginFailures,
  normalizeIp,
  isLoopbackIp,
  isPrivateIPv4,
  getLanAddresses,
};
