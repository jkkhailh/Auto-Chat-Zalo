require('dotenv').config();
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { exec } = require('child_process');

const store = require('./lib/store');
const aihay = require('./lib/aihay');
const zalo = require('./lib/zalo');
const auth = require('./lib/auth');

const PORT = Number(process.env.PORT || 3456);
const PUBLIC_DIR = path.join(__dirname, 'public');
const MAX_BODY_BYTES = 1024 * 1024;

// Random per-process token: only the dashboard page served by this process knows it
const SESSION_TOKEN = crypto.randomBytes(24).toString('hex');
const SESSION_TOKEN_BUF = Buffer.from(SESSION_TOKEN, 'utf8');

// Extra hostnames allowed for LAN access (e.g. "may-tinh-nha.local"), from .env
const EXTRA_LAN_HOSTNAMES = String(process.env.LAN_HOSTNAMES || '')
  .split(',')
  .map((h) => h.trim().toLowerCase())
  .filter(Boolean);

// LAN servers (one per private IPv4 of this machine) — started/stopped at runtime
const lanServers = new Map(); // ip -> http.Server

/** Host headers we accept: localhost always; LAN IPs/hostnames only while LAN access is on. */
function isAllowedHost(host) {
  const h = String(host || '').toLowerCase();
  if (h === `127.0.0.1:${PORT}` || h === `localhost:${PORT}`) return true;
  if (lanServers.size === 0) return false;
  const name = h.endsWith(`:${PORT}`) ? h.slice(0, -String(PORT).length - 1) : null;
  if (!name) return false;
  return lanServers.has(name) || EXTRA_LAN_HOSTNAMES.includes(name);
}

function isLocalRequest(req) {
  return auth.isLoopbackIp(req.socket.remoteAddress);
}

/** Login is required for every request that does not come from this machine. */
function needsLogin(req) {
  return !isLocalRequest(req);
}

function lanUrls() {
  return [
    ...Array.from(lanServers.keys()).map((ip) => `http://${ip}:${PORT}`),
    ...(lanServers.size ? EXTRA_LAN_HOSTNAMES.map((h) => `http://${h}:${PORT}`) : []),
  ];
}

function httpError(statusCode, message) {
  const err = new Error(message);
  err.statusCode = statusCode;
  return err;
}

function sendJson(res, statusCode, payload, extraHeaders = {}) {
  if (res.headersSent) return;
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    ...extraHeaders,
  });
  res.end(body);
}

function tokenMatches(value) {
  if (typeof value !== 'string' || !value) return false;
  const buf = Buffer.from(value, 'utf8');
  return buf.length === SESSION_TOKEN_BUF.length && crypto.timingSafeEqual(buf, SESSION_TOKEN_BUF);
}

/**
 * Returns null if the request is allowed, or { status, error } otherwise.
 * - Host header must be 127.0.0.1:PORT / localhost:PORT (anti DNS-rebinding)
 * - Origin (if present) must be the dashboard origin (anti CSRF)
 * - Non-GET API calls need the session token and a JSON content type when a body is sent
 */
function checkRequestSecurity(req, pathname, method) {
  // Remote clients must be on the local network (never the public internet)
  const remote = req.socket.remoteAddress;
  if (!auth.isLoopbackIp(remote) && !auth.isPrivateIPv4(remote)) {
    return { status: 403, error: 'Chỉ cho phép truy cập từ mạng nội bộ.' };
  }

  const host = String(req.headers.host || '').toLowerCase();
  if (!isAllowedHost(host)) {
    return { status: 403, error: 'Host không hợp lệ.' };
  }

  // Origin (if sent) must be exactly the origin the page was loaded from
  const origin = req.headers.origin;
  if (origin !== undefined && String(origin).toLowerCase() !== `http://${host}`) {
    return { status: 403, error: 'Origin không được phép.' };
  }

  const isLoginCall = method === 'POST' && pathname === '/api/login';

  // Login gate for remote devices
  if (needsLogin(req) && !isLoginCall && !auth.getSession(req)) {
    if (pathname.startsWith('/api/')) {
      return { status: 401, code: 'AUTH_REQUIRED', error: 'Vui lòng đăng nhập.' };
    }
    return { loginPage: true };
  }

  if (isLoginCall) {
    // No CSRF token yet before login: require a same-origin browser request instead
    if (origin === undefined) return { status: 403, error: 'Thiếu Origin.' };
    const contentType = String(req.headers['content-type'] || '').toLowerCase();
    if (!contentType.startsWith('application/json')) {
      return { status: 415, error: 'Content-Type phải là application/json.' };
    }
    return null;
  }

  if (pathname.startsWith('/api/') && method !== 'GET') {
    if (!tokenMatches(req.headers['x-zalobot-token'])) {
      return {
        status: 403,
        code: 'BAD_TOKEN',
        error: 'Thiếu hoặc sai token phiên. Hãy tải lại trang quản lý.',
      };
    }
    const contentLength = Number(req.headers['content-length'] || 0);
    const hasBody =
      (Number.isFinite(contentLength) && contentLength > 0) ||
      req.headers['transfer-encoding'] !== undefined;
    if (hasBody) {
      const contentType = String(req.headers['content-type'] || '').toLowerCase();
      if (!contentType.startsWith('application/json')) {
        return { status: 415, error: 'Content-Type phải là application/json.' };
      }
    }
  }
  return null;
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let settled = false;
    const fail = (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    };

    req.on('data', (chunk) => {
      if (settled) return;
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        chunks.length = 0;
        fail(httpError(413, 'Dữ liệu gửi lên quá lớn (tối đa 1MB).'));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (settled) return;
      const raw = Buffer.concat(chunks).toString('utf8');
      if (!raw.trim()) {
        settled = true;
        return resolve({});
      }
      let parsed;
      try {
        parsed = JSON.parse(raw);
      } catch {
        return fail(httpError(400, 'JSON không hợp lệ.'));
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return fail(httpError(400, 'Body phải là một object JSON.'));
      }
      settled = true;
      resolve(parsed);
    });
    req.on('error', (err) => fail(httpError(400, `Lỗi đọc dữ liệu: ${err.message}`)));
  });
}

function serveDashboard(res) {
  fs.readFile(path.join(PUBLIC_DIR, 'index.html'), 'utf8', (err, content) => {
    if (err) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not found');
      return;
    }
    const html = content.split('__ZALOBOT_TOKEN__').join(SESSION_TOKEN);
    res.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'X-Frame-Options': 'DENY',
    });
    res.end(html);
  });
}

function serveLoginPage(res, statusCode = 200) {
  fs.readFile(path.join(PUBLIC_DIR, 'login.html'), 'utf8', (err, content) => {
    if (err) {
      res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Thiếu file public/login.html');
      return;
    }
    res.writeHead(statusCode, {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'X-Frame-Options': 'DENY',
    });
    res.end(content);
  });
}

function requireLocal(req) {
  if (!isLocalRequest(req)) {
    throw httpError(403, 'Chỉ thay đổi được cài đặt bảo mật trên chính máy đang chạy ZaloBot.');
  }
}

function securityInfo(req) {
  const cfg = store.getConfig();
  return {
    isLocal: isLocalRequest(req),
    loggedIn: Boolean(auth.getSession(req)),
    hasPassword: Boolean(cfg.dashboardPasswordHash),
    lanAccess: Boolean(cfg.lanAccess),
    lanActive: lanServers.size > 0,
    lanUrls: lanUrls(),
    minPasswordLength: auth.MIN_PASSWORD_LENGTH,
  };
}

/** Open/close the LAN listeners to match config (no restart needed). */
async function applyLanAccess() {
  const cfg = store.getConfig();
  const want = Boolean(cfg.lanAccess && cfg.dashboardPasswordHash);
  const targetIps = want ? auth.getLanAddresses() : [];

  for (const [ip, srv] of lanServers) {
    if (!targetIps.includes(ip)) {
      lanServers.delete(ip);
      await new Promise((resolve) => {
        srv.close(() => resolve());
        if (typeof srv.closeAllConnections === 'function') srv.closeAllConnections();
      });
    }
  }

  for (const ip of targetIps) {
    if (lanServers.has(ip)) continue;
    const srv = http.createServer(handleRequest);
    try {
      await new Promise((resolve, reject) => {
        srv.once('error', reject);
        srv.listen(PORT, ip, () => {
          srv.removeListener('error', reject);
          resolve();
        });
      });
      srv.on('error', (err) => zalo.addLog('error', `Cổng LAN ${ip}:${PORT} lỗi: ${err.message}`));
      lanServers.set(ip, srv);
    } catch (err) {
      zalo.addLog('error', `Không mở được truy cập LAN trên ${ip}:${PORT} (${err.code || err.message}).`);
    }
  }

  if (want && targetIps.length === 0) {
    zalo.addLog('warn', 'Không tìm thấy địa chỉ mạng nội bộ (192.168.x.x / 10.x.x.x / 172.16-31.x.x) trên máy này.');
  }
  return lanUrls();
}

async function handleRequest(req, res) {
  let url;
  try {
    url = new URL(req.url, `http://127.0.0.1:${PORT}`);
  } catch {
    return sendJson(res, 400, { ok: false, error: 'URL không hợp lệ.' });
  }
  const pathname = url.pathname;
  const method = (req.method || 'GET').toUpperCase();

  const denied = checkRequestSecurity(req, pathname, method);
  if (denied && denied.loginPage) {
    if (method === 'GET' && (pathname === '/' || pathname === '/index.html' || pathname === '/login')) {
      return serveLoginPage(res);
    }
    return sendJson(res, 401, { ok: false, code: 'AUTH_REQUIRED', error: 'Vui lòng đăng nhập.' });
  }
  if (denied) {
    return sendJson(res, denied.status, { ok: false, code: denied.code, error: denied.error });
  }

  // ---- Authentication & security settings ----
  try {
    if (method === 'POST' && pathname === '/api/login') {
      const ip = auth.normalizeIp(req.socket.remoteAddress);
      const lockLeft = auth.loginLockRemainingMs(ip);
      if (lockLeft > 0) {
        return sendJson(res, 429, {
          ok: false,
          error: `Sai mật khẩu quá nhiều lần. Thử lại sau ${Math.ceil(lockLeft / 60000)} phút.`,
        });
      }
      const body = await readJsonBody(req);
      const hash = store.getConfig().dashboardPasswordHash;
      const ok = Boolean(hash) && (await auth.verifyPassword(String(body.password || ''), hash));
      if (!ok) {
        auth.recordLoginFailure(ip);
        zalo.addLog('warn', `Đăng nhập dashboard thất bại từ ${ip}.`);
        await new Promise((r) => setTimeout(r, 600)); // slow down guessing
        return sendJson(res, 401, {
          ok: false,
          error: hash ? 'Sai mật khẩu.' : 'Chưa đặt mật khẩu cho ZaloBot.',
        });
      }
      auth.clearLoginFailures(ip);
      const sid = auth.createSession(ip);
      zalo.addLog('info', `Thiết bị ${ip} đã đăng nhập dashboard.`);
      return sendJson(res, 200, { ok: true }, { 'Set-Cookie': auth.sessionCookie(sid) });
    }

    if (method === 'POST' && pathname === '/api/logout') {
      auth.destroySession(req);
      return sendJson(res, 200, { ok: true }, { 'Set-Cookie': auth.clearCookie() });
    }

    if (method === 'GET' && pathname === '/api/security') {
      return sendJson(res, 200, { ok: true, security: securityInfo(req) });
    }

    if (method === 'POST' && pathname === '/api/security/password') {
      requireLocal(req);
      const body = await readJsonBody(req);
      const current = store.getConfig().dashboardPasswordHash;
      if (body.newPassword === null || body.newPassword === '') {
        // Remove password (also turns LAN access off)
        if (current && !(await auth.verifyPassword(String(body.currentPassword || ''), current))) {
          throw httpError(400, 'Mật khẩu hiện tại không đúng.');
        }
        store.setDashboardPasswordHash('');
        auth.destroyAllSessions();
        await applyLanAccess();
        zalo.addLog('warn', 'Đã xóa mật khẩu dashboard và tắt truy cập mạng nội bộ.');
        return sendJson(res, 200, { ok: true, security: securityInfo(req) });
      }
      if (current && !(await auth.verifyPassword(String(body.currentPassword || ''), current))) {
        throw httpError(400, 'Mật khẩu hiện tại không đúng.');
      }
      const problem = auth.validateNewPassword(body.newPassword);
      if (problem) throw httpError(400, problem);
      store.setDashboardPasswordHash(await auth.hashPassword(String(body.newPassword)));
      auth.destroyAllSessions(); // old logins on other devices stop working
      zalo.addLog('success', current ? 'Đã đổi mật khẩu dashboard.' : 'Đã đặt mật khẩu dashboard.');
      return sendJson(res, 200, { ok: true, security: securityInfo(req) });
    }

    if (method === 'POST' && pathname === '/api/security/lan') {
      requireLocal(req);
      const body = await readJsonBody(req);
      store.setLanAccess(Boolean(body.enabled));
      if (!body.enabled) auth.destroyAllSessions();
      const urls = await applyLanAccess();
      zalo.addLog(
        body.enabled ? 'success' : 'info',
        body.enabled
          ? `Đã mở truy cập mạng nội bộ: ${urls.join(', ') || '(chưa có địa chỉ LAN)'}`
          : 'Đã tắt truy cập mạng nội bộ.'
      );
      return sendJson(res, 200, { ok: true, security: securityInfo(req) });
    }
  } catch (err) {
    const statusCode = err.statusCode || 500;
    if (statusCode >= 500) console.error('API error:', err);
    return sendJson(res, statusCode, { ok: false, error: err.message || 'Lỗi máy chủ.' });
  }

  // Lets an already-open dashboard tab recover after a server restart (new token).
  // Safe: Host check blocks DNS rebinding, and no CORS headers → other sites can't read it.
  if (method === 'GET' && pathname === '/api/session') {
    return sendJson(res, 200, { ok: true, token: SESSION_TOKEN });
  }

  try {
    // Serve Web Dashboard
    if (method === 'GET' && (pathname === '/' || pathname === '/index.html')) {
      return serveDashboard(res);
    }

    // Status & Logs
    if (method === 'GET' && pathname === '/api/status') {
      return sendJson(res, 200, {
        status: zalo.getStatus(),
        config: store.getPublicConfig(),
        logs: zalo.getLogs(),
      });
    }

    if (method === 'POST' && pathname === '/api/logs/clear') {
      zalo.clearLogs();
      return sendJson(res, 200, { ok: true });
    }

    // Settings
    if (method === 'POST' && pathname === '/api/settings') {
      const body = await readJsonBody(req);
      store.updateSettings(body);
      if (body.globalEnabled !== undefined) {
        zalo.addLog(
          body.globalEnabled ? 'success' : 'warn',
          body.globalEnabled
            ? 'Đã BẬT Auto-Chat toàn hệ thống.'
            : 'Đã TẮT Auto-Chat toàn hệ thống.'
        );
      }
      return sendJson(res, 200, {
        ok: true,
        config: store.getPublicConfig(),
        status: zalo.getStatus(),
      });
    }

    // AI Hay Models & Test
    if (method === 'GET' && pathname === '/api/models') {
      const force = url.searchParams.get('refresh') === '1';
      const models = await aihay.listModels({ forceRefresh: force });
      return sendJson(res, 200, { ok: true, models, warnings: models.warnings || [] });
    }

    if (method === 'POST' && pathname === '/api/test-ai') {
      const body = await readJsonBody(req);
      const message = String(body.message || 'Chào bạn, đang làm gì đó?').trim();
      const friendName = String(body.friendName || 'Bạn thân').trim();
      const result = await aihay.generateReply({
        friendName,
        message,
        customPrompt: body.customPrompt || '',
        overrideModel: body.model || null,
        overridePrompt: body.systemPrompt || null,
        overrideSignature: body.signature,
        selectiveReply: body.selectiveReply === undefined ? undefined : Boolean(body.selectiveReply),
      });
      return sendJson(res, 200, { ok: true, ...result });
    }

    // Conversations CRUD
    if (method === 'GET' && pathname === '/api/conversations') {
      return sendJson(res, 200, {
        ok: true,
        conversations: store.getConfig().conversations,
      });
    }

    if (method === 'POST' && pathname === '/api/conversations') {
      const body = await readJsonBody(req);
      const name = String(body.name || '').trim();
      if (!name) {
        return sendJson(res, 400, { ok: false, error: 'Tên hội thoại không được để trống.' });
      }
      const extra = {
        enabled: body.enabled !== undefined ? Boolean(body.enabled) : true,
      };
      if (body.customPrompt !== undefined) extra.customPrompt = String(body.customPrompt ?? '');
      if (body.note !== undefined) extra.note = String(body.note ?? '');
      const created = store.upsertConversation(name, extra);
      if (!created) {
        return sendJson(res, 400, { ok: false, error: 'Tên hội thoại không hợp lệ.' });
      }
      zalo.addLog('info', `Đã thêm/cập nhật hội thoại "${created.name}" (${created.enabled ? 'BẬT' : 'TẮT'}).`);
      return sendJson(res, 200, { ok: true, conversation: created });
    }

    if (method === 'POST' && pathname === '/api/conversations/bulk-toggle') {
      const body = await readJsonBody(req);
      const enabled = Boolean(body.enabled);
      const conversations = store.setAllConversationsEnabled(enabled);
      zalo.addLog('info', `Đã ${enabled ? 'BẬT' : 'TẮT'} tất cả hội thoại.`);
      return sendJson(res, 200, { ok: true, conversations });
    }

    if (pathname.startsWith('/api/conversations/')) {
      let id;
      try {
        id = decodeURIComponent(pathname.slice('/api/conversations/'.length));
      } catch {
        return sendJson(res, 400, { ok: false, error: 'Mã hội thoại không hợp lệ.' });
      }
      if (method === 'PATCH' || method === 'PUT') {
        const body = await readJsonBody(req);
        const updated = store.updateConversation(id, body);
        if (!updated) {
          return sendJson(res, 404, { ok: false, error: 'Không tìm thấy hội thoại.' });
        }
        if (body.enabled !== undefined) {
          zalo.addLog(
            updated.enabled ? 'success' : 'info',
            `${updated.enabled ? 'BẬT' : 'TẮT'} auto-chat cho "${updated.name}".`
          );
        }
        return sendJson(res, 200, { ok: true, conversation: updated });
      }
      if (method === 'DELETE') {
        const deleted = store.deleteConversation(id);
        if (!deleted) {
          return sendJson(res, 404, { ok: false, error: 'Không tìm thấy hội thoại.' });
        }
        zalo.addLog('info', `Đã xóa hội thoại "${deleted.name}" khỏi danh sách.`);
        return sendJson(res, 200, { ok: true });
      }
    }

    // Browser Controls
    if (method === 'POST' && pathname === '/api/browser/start') {
      const status = await zalo.startBrowser();
      return sendJson(res, 200, { ok: true, status });
    }

    if (method === 'POST' && pathname === '/api/browser/stop') {
      const status = await zalo.stopBrowser();
      return sendJson(res, 200, { ok: true, status });
    }

    if (method === 'POST' && pathname === '/api/browser/login') {
      const status = await zalo.openLoginPage();
      return sendJson(res, 200, { ok: true, status });
    }

    if (method === 'POST' && pathname === '/api/browser/scan') {
      const result = await zalo.scanConversations();
      return sendJson(res, 200, { ok: true, ...result });
    }

    return sendJson(res, 404, { ok: false, error: 'Endpoint không tồn tại.' });
  } catch (err) {
    const statusCode = err.statusCode || 500;
    if (statusCode >= 500) console.error('API error:', err);
    const extraHeaders = statusCode === 413 ? { Connection: 'close' } : {};
    return sendJson(
      res,
      statusCode,
      { ok: false, error: err.message || 'Lỗi máy chủ.' },
      extraHeaders
    );
  }
}

const server = http.createServer(handleRequest);

server.on('error', (err) => {
  if (err.code === 'EADDRINUSE') {
    console.error(
      `[LỖI] Cổng ${PORT} đang được sử dụng bởi chương trình khác (có thể ZaloBot đang chạy sẵn). ` +
        `Hãy đóng tiến trình đó hoặc đặt biến môi trường PORT khác trong .env rồi chạy lại.`
    );
  } else if (err.code === 'EACCES') {
    console.error(`[LỖI] Không có quyền mở cổng ${PORT}. Hãy chọn cổng khác (PORT trong .env).`);
  } else {
    console.error('[LỖI] Máy chủ gặp lỗi:', err.message);
  }
  try {
    store.flushSync();
  } catch {
    // ignore
  }
  process.exit(1);
});

let shuttingDown = false;
async function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`\nNhận tín hiệu ${signal}, đang tắt ZaloBot an toàn...`);

  // Hard stop if something hangs
  const forceTimer = setTimeout(() => {
    try {
      store.flushSync();
    } catch {
      // ignore
    }
    process.exit(1);
  }, 10000);
  forceTimer.unref();

  try {
    await Promise.race([
      zalo.stopBrowser(),
      new Promise((resolve) => setTimeout(resolve, 5000).unref()),
    ]);
  } catch (err) {
    console.error('Lỗi khi đóng trình duyệt:', err.message);
  }

  try {
    store.flushSync();
  } catch (err) {
    console.error('Lỗi khi lưu config.json:', err.message);
  }

  for (const srv of lanServers.values()) {
    srv.close();
    if (typeof srv.closeAllConnections === 'function') srv.closeAllConnections();
  }
  lanServers.clear();
  server.close(() => process.exit(0));
  if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
  setTimeout(() => process.exit(0), 2000).unref();
}

function startServer() {
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));

  server.listen(PORT, '127.0.0.1', () => {
    const url = `http://localhost:${PORT}`;
    console.log('====================================================');
    console.log('  Zalo AI Auto-Chat Dashboard (Powered by AI Hay)');
    console.log(`  Mở giao diện quản lý tại: ${url}`);
    console.log('====================================================');
    zalo.addLog('info', `Giao diện quản lý đã sẵn sàng tại ${url}`);

    const cfg = store.getConfig();
    if (cfg.lanAccess && !cfg.dashboardPasswordHash) {
      zalo.addLog('warn', 'Truy cập mạng nội bộ đang bật nhưng chưa có mật khẩu → giữ chỉ truy cập trên máy này.');
    }
    applyLanAccess()
      .then((urls) => {
        if (urls.length) {
          console.log(`  Truy cập trong mạng nội bộ (cần mật khẩu): ${urls.join('  ')}`);
          zalo.addLog('info', `Truy cập mạng nội bộ (cần đăng nhập): ${urls.join(', ')}`);
        }
      })
      .catch((err) => zalo.addLog('error', `Lỗi mở truy cập mạng nội bộ: ${err.message}`));

    // Auto-open dashboard in default browser unless --no-open is passed
    if (!process.argv.includes('--no-open') && process.platform === 'win32') {
      exec(`start "" "${url}"`);
    }
  });
  return server;
}

if (require.main === module) {
  startServer();
}

module.exports = { server, startServer, SESSION_TOKEN, applyLanAccess, lanServers };
