const fs = require('fs');
const path = require('path');

const CONFIG_PATH = path.join(__dirname, '..', 'config.json');
const TMP_PATH = `${CONFIG_PATH}.tmp`;
const DEFAULT_BASE_URL = 'https://api.ai-hay.vn/v1/gateway';
const BASE_URL_ALLOWLIST = ['api.ai-hay.vn'];
const SYNCING_PLACEHOLDER = '[Tin nhắn đang đồng bộ]';

const DEFAULT_CONFIG = {
  globalEnabled: false,
  aihayBaseUrl: process.env.AIHAY_BASE_URL || DEFAULT_BASE_URL,
  aihayApiKey: process.env.AIHAY_API_KEY || '',
  googleApiKey: '', // Google AI Studio (Gemini API) key; .env GOOGLE_API_KEY takes effect at load
  model: 'aihay/hayvl-1',
  fallbackModel: 'aihay/hayvl-1', // used when the main model's provider is down (502/503/504)
  systemPrompt:
    'Bạn là chính tôi đang nhắn tin trên Zalo. Hãy đọc tin nhắn của bạn bè và trả lời ngắn gọn (1-2 câu), tự nhiên, thân thiện, đúng phong cách chat tiếng Việt đời thường. Không dùng markdown, không giải thích dài dòng, chỉ trả về đúng nội dung tin nhắn cần gửi.',
  signature: '--AI chatbot--',
  temperature: 0.7,
  maxTokens: 200,
  checkIntervalMs: 4000,
  replyDelayMs: 1200,
  typingDelayMs: 30,
  contextMessages: 8,
  maxRepliesPerMinute: 6,
  readImages: true,
  selectiveReply: true, // AI may decline messages it cannot answer confidently
  requireTrigger: false, // only reply when the message contains a trigger keyword
  triggerKeywords: '@bot, /bot',
  maxImagesPerReply: 2,
  lanAccess: false,
  dashboardPasswordHash: '',
  conversations: [],
};

// Numeric settings: [fallback, min, max]
const NUMERIC_LIMITS = {
  temperature: [0.7, 0, 2],
  maxTokens: [200, 32, 2000],
  checkIntervalMs: [4000, 1500, 60000],
  replyDelayMs: [1200, 0, 30000],
  typingDelayMs: [30, 0, 200],
  contextMessages: [8, 1, 20],
  maxRepliesPerMinute: [6, 1, 30],
  maxImagesPerReply: [2, 0, 4],
};
const INTEGER_KEYS = new Set([
  'maxTokens',
  'checkIntervalMs',
  'replyDelayMs',
  'typingDelayMs',
  'contextMessages',
  'maxRepliesPerMinute',
  'maxImagesPerReply',
]);

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function normalizeName(name) {
  return String(name || '')
    .normalize('NFC')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Parse a number and clamp it to [min, max]. Accepts 0 as a valid value
 * (unlike `Number(x) || fallback`). Empty / null / NaN → fallback.
 */
function clampNumber(val, fallback, min, max) {
  if (val === null || val === undefined || (typeof val === 'string' && val.trim() === '')) {
    return fallback;
  }
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

function clampSetting(key, val) {
  const [fallback, min, max] = NUMERIC_LIMITS[key];
  const n = clampNumber(val, fallback, min, max);
  return INTEGER_KEYS.has(key) ? Math.round(n) : n;
}

function envApiKey() {
  return String(process.env.AIHAY_API_KEY || '').trim();
}

function envGoogleKey() {
  return String(process.env.GOOGLE_API_KEY || process.env.GEMINI_API_KEY || '').trim();
}

function getAllowedHosts() {
  const hosts = new Set(BASE_URL_ALLOWLIST);
  const envUrl = String(process.env.AIHAY_BASE_URL || '').trim();
  if (envUrl) {
    try {
      hosts.add(new URL(envUrl).hostname.toLowerCase());
    } catch {
      // ignore invalid env URL
    }
  }
  return hosts;
}

function badRequest(message) {
  const err = new Error(message);
  err.statusCode = 400;
  return err;
}

/**
 * Validate the AI Hay base URL: must be https and the hostname must be in the
 * allowlist (api.ai-hay.vn + hostname of AIHAY_BASE_URL if set).
 * Returns the normalized URL (no trailing slash). Throws Error with statusCode 400.
 */
function validateBaseUrl(url) {
  const raw = String(url === undefined || url === null ? '' : url).trim();
  if (!raw) throw badRequest('Địa chỉ Base URL của AI Hay không được để trống.');
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    throw badRequest(`Địa chỉ Base URL của AI Hay không hợp lệ: "${raw.slice(0, 200)}".`);
  }
  if (parsed.protocol !== 'https:') {
    throw badRequest('Base URL của AI Hay bắt buộc phải dùng giao thức https://.');
  }
  if (parsed.username || parsed.password) {
    throw badRequest('Base URL của AI Hay không được chứa thông tin đăng nhập.');
  }
  const host = parsed.hostname.toLowerCase();
  const allowed = getAllowedHosts();
  if (!allowed.has(host)) {
    throw badRequest(
      `Tên miền "${host}" không nằm trong danh sách được phép (${Array.from(allowed).join(', ')}). ` +
        'Nếu cần dùng tên miền khác, hãy khai báo AIHAY_BASE_URL trong file .env.'
    );
  }
  parsed.hash = '';
  parsed.search = '';
  return parsed.toString().replace(/\/+$/, '');
}

function safeBaseUrl(url) {
  try {
    return validateBaseUrl(url);
  } catch (err) {
    console.warn(`[store] ${err.message} → dùng mặc định ${DEFAULT_BASE_URL}`);
    return DEFAULT_BASE_URL;
  }
}

function sleepSync(ms) {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  } catch {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      // busy wait fallback
    }
  }
}

// Per-conversation trigger mode: follow global setting / always require / never require
const TRIGGER_MODES = ['default', 'required', 'off'];

function maskKey(k) {
  if (!k) return '';
  if (k.length <= 10) return '***';
  return `${k.slice(0, 5)}...${k.slice(-3)}`;
}

// ---------------------------------------------------------------------------
// Conversation shape
// ---------------------------------------------------------------------------

function normalizeConversation(c) {
  if (!c || typeof c !== 'object') return null;
  const name = normalizeName(c.name);
  if (!name) return null;
  return {
    id: normalizeName(c.id || name).toLowerCase(),
    name,
    enabled: Boolean(c.enabled),
    customPrompt: String(c.customPrompt || ''),
    note: String(c.note || ''),
    lastSeen: c.lastSeen || null,
    lastMessage: String(c.lastMessage || ''),
    lastReply: String(c.lastReply || ''),
    lastReplyAt: c.lastReplyAt || null,
    replyCount: clampNumber(c.replyCount, 0, 0, Number.MAX_SAFE_INTEGER),
    unread: Boolean(c.unread),
    lastProcessedSig: String(c.lastProcessedSig || ''),
    needsAttention: String(c.needsAttention || ''),
    trigger: TRIGGER_MODES.includes(c.trigger) ? c.trigger : 'default',
  };
}

/** Only keep fields that are explicitly defined, coerced to the right type. */
function coerceConversationFields(extra) {
  const out = {};
  if (!extra || typeof extra !== 'object') return out;
  if (extra.enabled !== undefined) out.enabled = Boolean(extra.enabled);
  for (const k of ['customPrompt', 'note', 'lastMessage', 'lastReply', 'lastProcessedSig', 'needsAttention']) {
    if (extra[k] !== undefined) out[k] = String(extra[k] === null ? '' : extra[k]);
  }
  for (const k of ['lastSeen', 'lastReplyAt']) {
    if (extra[k] !== undefined) out[k] = extra[k] || null;
  }
  if (extra.replyCount !== undefined) {
    out.replyCount = clampNumber(extra.replyCount, 0, 0, Number.MAX_SAFE_INTEGER);
  }
  if (extra.unread !== undefined) out.unread = Boolean(extra.unread);
  return out;
}

function sortConversations(list) {
  return list.sort((a, b) => {
    if (a.enabled !== b.enabled) return a.enabled ? -1 : 1;
    if (a.unread !== b.unread) return a.unread ? -1 : 1;
    return a.name.localeCompare(b.name, 'vi');
  });
}

// ---------------------------------------------------------------------------
// Load / save
// ---------------------------------------------------------------------------

let state = null;
let dirty = false;
let saveTimer = null;

function buildDefaultConfig() {
  return {
    ...DEFAULT_CONFIG,
    aihayApiKey: envApiKey(),
    googleApiKey: envGoogleKey(),
    aihayBaseUrl: safeBaseUrl(DEFAULT_CONFIG.aihayBaseUrl),
    conversations: [],
  };
}

function normalizeLoadedConfig(parsed) {
  const cfg = { ...DEFAULT_CONFIG, ...parsed };
  cfg.globalEnabled = Boolean(parsed.globalEnabled);
  cfg.lanAccess = Boolean(parsed.lanAccess);
  cfg.dashboardPasswordHash =
    typeof parsed.dashboardPasswordHash === 'string' && parsed.dashboardPasswordHash.startsWith('scrypt$')
      ? parsed.dashboardPasswordHash
      : '';
  cfg.requireTrigger = Boolean(parsed.requireTrigger);
  cfg.triggerKeywords = typeof parsed.triggerKeywords === 'string' && parsed.triggerKeywords.trim()
    ? parsed.triggerKeywords.slice(0, 200)
    : DEFAULT_CONFIG.triggerKeywords;
  cfg.selectiveReply = parsed.selectiveReply === undefined ? DEFAULT_CONFIG.selectiveReply : Boolean(parsed.selectiveReply);
  cfg.readImages = parsed.readImages === undefined ? DEFAULT_CONFIG.readImages : Boolean(parsed.readImages);
  cfg.aihayApiKey = String(parsed.aihayApiKey || envApiKey() || '');
  cfg.googleApiKey = String(parsed.googleApiKey || envGoogleKey() || '');
  cfg.aihayBaseUrl = safeBaseUrl(
    parsed.aihayBaseUrl || process.env.AIHAY_BASE_URL || DEFAULT_BASE_URL
  );
  for (const key of Object.keys(NUMERIC_LIMITS)) {
    cfg[key] = clampSetting(key, parsed[key]);
  }
  if (typeof cfg.model !== 'string' || !cfg.model.trim()) cfg.model = DEFAULT_CONFIG.model;
  if (typeof cfg.fallbackModel !== 'string') cfg.fallbackModel = DEFAULT_CONFIG.fallbackModel;
  if (typeof cfg.systemPrompt !== 'string') cfg.systemPrompt = DEFAULT_CONFIG.systemPrompt;
  if (typeof cfg.signature !== 'string') cfg.signature = DEFAULT_CONFIG.signature;

  const seen = new Map();
  const list = Array.isArray(parsed.conversations) ? parsed.conversations : [];
  for (const raw of list) {
    const c = normalizeConversation(raw);
    if (!c) continue;
    const prev = seen.get(c.id);
    if (prev) {
      // Duplicate after normalization: keep first, but don't lose custom data
      if (!prev.customPrompt && c.customPrompt) prev.customPrompt = c.customPrompt;
      if (!prev.note && c.note) prev.note = c.note;
      prev.enabled = prev.enabled || c.enabled;
      continue;
    }
    seen.set(c.id, c);
  }
  cfg.conversations = Array.from(seen.values());
  return cfg;
}

function serializeState(s) {
  const out = { ...s };
  const envKey = envApiKey();
  // Do not duplicate the .env key in plaintext inside config.json
  if (envKey && out.aihayApiKey === envKey) out.aihayApiKey = '';
  const envGoogle = envGoogleKey();
  if (envGoogle && out.googleApiKey === envGoogle) out.googleApiKey = '';
  return out;
}

function writeConfigFile(obj) {
  const json = JSON.stringify(serializeState(obj), null, 2);
  fs.writeFileSync(TMP_PATH, json, 'utf8');
  let lastErr = null;
  for (let attempt = 0; attempt < 6; attempt++) {
    try {
      fs.renameSync(TMP_PATH, CONFIG_PATH);
      return;
    } catch (err) {
      lastErr = err;
      if (!['EPERM', 'EBUSY', 'EACCES'].includes(err.code)) break;
      // Windows (antivirus / indexer / editor) may lock the file briefly
      sleepSync(40 * (attempt + 1));
    }
  }
  // Last resort: write directly (tmp file is kept until this succeeds)
  try {
    fs.writeFileSync(CONFIG_PATH, json, 'utf8');
    try {
      fs.unlinkSync(TMP_PATH);
    } catch {
      // ignore
    }
    console.warn(`[store] Không rename được config.json.tmp (${lastErr && lastErr.code}), đã ghi trực tiếp.`);
  } catch (err) {
    throw lastErr || err;
  }
}

function loadConfig() {
  if (!fs.existsSync(CONFIG_PATH)) {
    const fresh = buildDefaultConfig();
    writeConfigFile(fresh);
    return fresh;
  }

  let raw;
  try {
    raw = fs.readFileSync(CONFIG_PATH, 'utf8');
  } catch (err) {
    // Don't overwrite a file we simply couldn't read (locked, permissions...)
    throw new Error(
      `Không đọc được config.json (${err.message}). Đã dừng để tránh ghi đè mất dữ liệu — hãy đóng chương trình đang khóa file rồi chạy lại.`
    );
  }

  let parsed;
  try {
    parsed = JSON.parse(raw.replace(/^\uFEFF/, ''));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('Nội dung không phải một object JSON.');
    }
  } catch (err) {
    const backupPath = `${CONFIG_PATH}.corrupt-${Date.now()}`;
    fs.renameSync(CONFIG_PATH, backupPath); // throws → stop instead of overwriting
    console.error(
      `[store] config.json bị lỗi (${err.message}). Đã sao lưu sang ${path.basename(backupPath)} và tạo cấu hình mặc định mới.`
    );
    const fresh = buildDefaultConfig();
    writeConfigFile(fresh);
    return fresh;
  }

  return normalizeLoadedConfig(parsed);
}

/** Save immediately (user-initiated changes). */
function saveConfig(nextState = state) {
  state = nextState;
  if (saveTimer) {
    clearTimeout(saveTimer);
    saveTimer = null;
  }
  writeConfigFile(state);
  dirty = false;
  return state;
}

/** Debounced save for frequent background updates (scan, signatures). */
function scheduleSave(delayMs = 1500) {
  dirty = true;
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    if (!dirty) return;
    try {
      writeConfigFile(state);
      dirty = false;
    } catch (err) {
      console.error('[store] Lỗi lưu config.json (sẽ thử lại):', err.message);
      scheduleSave(delayMs * 2 > 30000 ? 30000 : delayMs * 2);
    }
  }, delayMs);
  if (typeof saveTimer.unref === 'function') saveTimer.unref();
}

/** Flush pending changes synchronously (call on shutdown). */
function flushSync() {
  if (saveTimer) {
    clearTimeout(saveTimer);
    saveTimer = null;
  }
  if (!dirty) return false;
  writeConfigFile(state);
  dirty = false;
  return true;
}

state = loadConfig();

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

function getConfig() {
  return state;
}

function getPublicConfig() {
  const { aihayApiKey, googleApiKey, dashboardPasswordHash, ...rest } = state;
  return {
    ...rest,
    hasApiKey: Boolean(aihayApiKey),
    maskedApiKey: maskKey(aihayApiKey),
    hasGoogleApiKey: Boolean(googleApiKey),
    maskedGoogleApiKey: maskKey(googleApiKey),
    googleKeyFromEnv: Boolean(googleApiKey) && googleApiKey === envGoogleKey(),
    hasDashboardPassword: Boolean(dashboardPasswordHash),
  };
}

/** Security settings are changed only through these (never via updateSettings). */
function setDashboardPasswordHash(hash) {
  const next = { ...state, dashboardPasswordHash: String(hash || '') };
  if (!next.dashboardPasswordHash) next.lanAccess = false; // no password → no LAN access
  return saveConfig(next);
}

function setLanAccess(enabled) {
  if (enabled && !state.dashboardPasswordHash) {
    const err = new Error('Hãy đặt mật khẩu trước khi mở truy cập mạng nội bộ.');
    err.statusCode = 400;
    throw err;
  }
  return saveConfig({ ...state, lanAccess: Boolean(enabled) });
}

function updateSettings(patch) {
  if (!patch || typeof patch !== 'object') return state;
  const next = { ...state };

  if (patch.globalEnabled !== undefined) next.globalEnabled = Boolean(patch.globalEnabled);
  if (patch.readImages !== undefined) next.readImages = Boolean(patch.readImages);
  if (patch.selectiveReply !== undefined) next.selectiveReply = Boolean(patch.selectiveReply);
  if (patch.requireTrigger !== undefined) next.requireTrigger = Boolean(patch.requireTrigger);
  if (patch.triggerKeywords !== undefined && patch.triggerKeywords !== null) {
    const kw = String(patch.triggerKeywords).slice(0, 200).trim();
    if (!kw && next.requireTrigger) {
      const err = new Error('Hãy nhập ít nhất một cú pháp gọi bot (vd: @bot, /bot).');
      err.statusCode = 400;
      throw err;
    }
    next.triggerKeywords = kw || DEFAULT_CONFIG.triggerKeywords;
  }

  if (patch.aihayBaseUrl !== undefined && patch.aihayBaseUrl !== null && String(patch.aihayBaseUrl).trim() !== '') {
    next.aihayBaseUrl = validateBaseUrl(patch.aihayBaseUrl);
  }

  if (patch.aihayApiKey !== undefined && patch.aihayApiKey !== null) {
    const key = String(patch.aihayApiKey).trim();
    if (key) next.aihayApiKey = key; // blank in UI = keep existing key
  }

  if (patch.googleApiKey !== undefined && patch.googleApiKey !== null) {
    const key = String(patch.googleApiKey).trim();
    if (key) {
      if (!/^[A-Za-z0-9_\-.]{20,200}$/.test(key)) {
        const err = new Error('Google AI Studio API Key không hợp lệ (thường bắt đầu bằng "AIza...").');
        err.statusCode = 400;
        throw err;
      }
      next.googleApiKey = key; // blank in UI = keep existing key
    }
  }
  if (patch.clearGoogleApiKey === true) next.googleApiKey = '';

  if (patch.model !== undefined && patch.model !== null) {
    const model = String(patch.model).trim();
    if (model) next.model = model;
  }

  if (patch.fallbackModel !== undefined && patch.fallbackModel !== null) {
    next.fallbackModel = String(patch.fallbackModel).trim(); // '' = no fallback
  }

  for (const key of ['systemPrompt', 'signature']) {
    if (patch[key] !== undefined && patch[key] !== null) next[key] = String(patch[key]).trim();
  }

  for (const key of Object.keys(NUMERIC_LIMITS)) {
    if (patch[key] !== undefined) next[key] = clampSetting(key, patch[key]);
  }

  return saveConfig(next);
}

function upsertConversation(name, extra = {}) {
  const cleanName = normalizeName(name);
  if (!cleanName) return null;
  const id = cleanName.toLowerCase();
  const fields = coerceConversationFields(extra);
  const conversations = [...state.conversations];
  const idx = conversations.findIndex(
    (c) => c.id === id || normalizeName(c.name).toLowerCase() === id
  );

  if (idx >= 0) {
    const updated = { ...conversations[idx], name: cleanName, ...fields };
    conversations[idx] = updated;
    saveConfig({ ...state, conversations });
    return updated;
  }

  const created = {
    id,
    name: cleanName,
    enabled: false,
    customPrompt: '',
    note: '',
    lastSeen: new Date().toISOString(),
    lastMessage: '',
    lastReply: '',
    lastReplyAt: null,
    replyCount: 0,
    unread: false,
    lastProcessedSig: '',
    needsAttention: '',
    trigger: 'default',
    ...fields,
  };
  conversations.unshift(created);
  saveConfig({ ...state, conversations });
  return created;
}

function syncScannedConversations(scannedList) {
  if (!Array.isArray(scannedList) || scannedList.length === 0) return state.conversations;
  const now = new Date().toISOString();
  let changed = false;

  const scannedMap = new Map();
  for (const item of scannedList) {
    const cleanName = normalizeName(item && item.name);
    if (!cleanName) continue;
    const key = cleanName.toLowerCase();
    if (!scannedMap.has(key)) scannedMap.set(key, { ...item, name: cleanName });
  }

  const map = new Map();
  for (const c of state.conversations) {
    const copy = { ...c };
    if (!scannedMap.has(c.id) && copy.unread) {
      copy.unread = false;
      changed = true;
    }
    map.set(c.id, copy);
  }

  for (const [key, item] of scannedMap) {
    const preview = String(item.preview || '').trim();
    const existing = map.get(key);
    if (existing) {
      if (existing.name !== item.name) {
        existing.name = item.name;
        changed = true;
      }
      const unread = Boolean(item.unread);
      if (existing.unread !== unread) {
        existing.unread = unread;
        changed = true;
      }
      if (preview) {
        const isPlaceholder = preview === SYNCING_PLACEHOLDER;
        const canOverwrite =
          !isPlaceholder || !existing.lastMessage || existing.lastMessage === SYNCING_PLACEHOLDER;
        if (canOverwrite && existing.lastMessage !== preview) {
          existing.lastMessage = preview;
          changed = true;
        }
      }
      existing.lastSeen = now; // RAM only — does not mark dirty
    } else {
      map.set(key, {
        id: key,
        name: item.name,
        enabled: false, // Always OFF by default for safety
        customPrompt: '',
        note: '',
        lastSeen: now,
        lastMessage: preview,
        lastReply: '',
        lastReplyAt: null,
        replyCount: 0,
        unread: Boolean(item.unread),
        lastProcessedSig: '',
        needsAttention: '',
        trigger: 'default',
      });
      changed = true;
    }
  }

  const merged = sortConversations(Array.from(map.values()));
  state = { ...state, conversations: merged };
  if (changed) scheduleSave();
  return merged;
}

function setConversationLastSig(id, sig) {
  const key = String(id || '').toLowerCase();
  const value = String(sig || '');
  const idx = state.conversations.findIndex((c) => c.id === key);
  if (idx === -1) return null;
  if (state.conversations[idx].lastProcessedSig === value) return state.conversations[idx];
  const conversations = [...state.conversations];
  conversations[idx] = { ...conversations[idx], lastProcessedSig: value };
  state = { ...state, conversations };
  scheduleSave();
  return conversations[idx];
}

/** Mark/clear "needs a human reply" (reason text, '' = clear). Background save. */
function setConversationAttention(id, reason) {
  const key = String(id || '').toLowerCase();
  const value = String(reason || '').slice(0, 200);
  const idx = state.conversations.findIndex((c) => c.id === key);
  if (idx === -1) return null;
  if ((state.conversations[idx].needsAttention || '') === value) return state.conversations[idx];
  const conversations = [...state.conversations];
  conversations[idx] = { ...conversations[idx], needsAttention: value };
  state = { ...state, conversations };
  scheduleSave();
  return conversations[idx];
}

function updateConversation(id, patch) {
  const key = normalizeName(id).toLowerCase();
  const conversations = [...state.conversations];
  const idx = conversations.findIndex((c) => c.id === key);
  if (idx === -1) return null;
  if (!patch || typeof patch !== 'object') return conversations[idx];

  const updated = { ...conversations[idx] };
  if (patch.enabled !== undefined) updated.enabled = Boolean(patch.enabled);
  if (patch.customPrompt !== undefined) updated.customPrompt = String(patch.customPrompt ?? '');
  if (patch.note !== undefined) updated.note = String(patch.note ?? '');
  if (patch.trigger !== undefined) {
    if (!TRIGGER_MODES.includes(patch.trigger)) {
      const err = new Error('Chế độ cú pháp không hợp lệ.');
      err.statusCode = 400;
      throw err;
    }
    updated.trigger = patch.trigger;
  }
  if (patch.name !== undefined) {
    const newName = normalizeName(patch.name);
    if (newName) {
      const newId = newName.toLowerCase();
      const clash = conversations.findIndex((c, i) => i !== idx && c.id === newId);
      if (clash !== -1) {
        const err = new Error(`Đã tồn tại hội thoại khác tên "${conversations[clash].name}".`);
        err.statusCode = 409;
        throw err;
      }
      updated.name = newName;
      updated.id = newId;
    }
  }
  conversations[idx] = updated;
  saveConfig({ ...state, conversations });
  return updated;
}

function deleteConversation(id) {
  const key = normalizeName(id).toLowerCase();
  const idx = state.conversations.findIndex((c) => c.id === key);
  if (idx === -1) return null;
  const deleted = state.conversations[idx];
  const conversations = state.conversations.filter((_, i) => i !== idx);
  saveConfig({ ...state, conversations });
  return deleted;
}

function setAllConversationsEnabled(enabled) {
  const conversations = state.conversations.map((c) => ({
    ...c,
    enabled: Boolean(enabled),
  }));
  saveConfig({ ...state, conversations });
  return conversations;
}

function getConversationByName(name) {
  const key = normalizeName(name).toLowerCase();
  return state.conversations.find((c) => c.id === key) || null;
}

function recordReply(name, incomingText, replyText) {
  const existing = getConversationByName(name);
  if (!existing) return;
  const now = new Date().toISOString();
  upsertConversation(existing.name, {
    lastSeen: now,
    lastMessage: incomingText,
    lastReply: replyText,
    lastReplyAt: now,
    replyCount: (existing.replyCount || 0) + 1,
    unread: false,
  });
}

module.exports = {
  normalizeName,
  clampNumber,
  validateBaseUrl,
  getConfig,
  getPublicConfig,
  updateSettings,
  upsertConversation,
  syncScannedConversations,
  setConversationLastSig,
  setConversationAttention,
  updateConversation,
  deleteConversation,
  setAllConversationsEnabled,
  getConversationByName,
  recordReply,
  flushSync,
  setDashboardPasswordHash,
  setLanAccess,
  SYNCING_PLACEHOLDER,
};
