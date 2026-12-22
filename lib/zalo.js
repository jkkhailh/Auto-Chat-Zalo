const path = require('path');
const puppeteer = require('puppeteer');
const store = require('./store');
const aihay = require('./aihay');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const MAX_LOGS = 150;
const logs = [];

function addLog(level, message, meta = null) {
  const entry = {
    id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    time: new Date().toISOString(),
    level, // 'info' | 'success' | 'warn' | 'error'
    message,
    meta,
  };
  logs.unshift(entry);
  if (logs.length > MAX_LOGS) logs.length = MAX_LOGS;
  const tag = `[${level.toUpperCase()}]`;
  console.log(`${tag} ${message}`);
  return entry;
}

function getLogs() {
  return logs;
}

function clearLogs() {
  logs.length = 0;
}

// ---------------------------------------------------------------------------
// Constants & state
// ---------------------------------------------------------------------------

const ZALO_CHAT_URL = 'https://chat.zalo.me/';
const ZALO_LOGIN_URL = 'https://id.zalo.me/account?continue=https%3A%2F%2Fchat.zalo.me%2F';

// Only the chat composer — never any contenteditable on the page
const INPUT_SELECTOR =
  '#richInput, #chat-input-content-id [contenteditable="true"], #chatInput [contenteditable="true"]';

const ERROR_COOLDOWN_MS = 15000;
const RATE_WINDOW_MS = 60000;
const ACTIVE_CHAT_WAIT_MS = 2500;

let browser = null;
let page = null;
let browserStatus = 'stopped'; // 'stopped' | 'launching' | 'waiting_login' | 'ready' | 'error'
let lastError = null;
let loopRunning = false;
let loopGen = 0; // generation counter: only the latest loop may keep running
let stopRequested = false;
let busyLock = false;
let lastScanAt = null;
let launchPromise = null;
let launchToken = 0;

// convId -> signature of last message we successfully replied to
const lastProcessedMessage = new Map();
// convId -> timestamp until which we skip this conversation (after errors)
const cooldownUntil = new Map();
// convId -> array of reply timestamps (sliding window rate limit)
const replyTimestamps = new Map();
// convId -> last time we logged a rate-limit warning
const rateWarnAt = new Map();

const attachedPages = new WeakSet();
let lastFallbackWarnAt = 0;
// Sidebar preview last seen per conversation: spots "@bot ..." I typed myself (e.g. from my phone)
const sidebarPreviewSeen = new Map();

// ---------------------------------------------------------------------------
// Trigger keywords (@bot, /bot...): optionally reply only when summoned
// ---------------------------------------------------------------------------

function parseTriggerKeywords(str) {
  return String(str || '')
    .split(/[,\n;]+/)
    .map((k) => k.trim())
    .filter((k) => k.length > 0 && k.length <= 30)
    .slice(0, 10);
}

function escapeRegex(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function triggerRegex(keywords) {
  if (!keywords.length) return null;
  // Whole-token match, case-insensitive: "@bot", "@Bot ơi", "/bot giúp", not "@botnet" / "robot"
  const alt = keywords.map(escapeRegex).join('|');
  return new RegExp(`(^|[\\s,.!?:;()"'])(${alt})(?=$|[\\s,.!?:;()"'])`, 'iu');
}

function triggerRequired(conv, cfg) {
  if (conv.trigger === 'required') return true;
  if (conv.trigger === 'off') return false;
  return Boolean(cfg.requireTrigger);
}

function stripTrigger(text, re) {
  if (!re) return String(text || '');
  const g = new RegExp(re.source, 'giu');
  return String(text || '').replace(g, '$1').replace(/\s{2,}/g, ' ').replace(/\s+([,.!?])/g, '$1').replace(/^[\s,:;.\-–]+/, '').trim();
}

function nameKey(name) {
  return store.normalizeName(name).toLowerCase();
}

function num(value, fallback) {
  const n = Number(value);
  return value !== null && value !== undefined && value !== '' && Number.isFinite(n) ? n : fallback;
}

function getStatus() {
  const cfg = store.getConfig();
  return {
    browserStatus,
    lastError,
    loopRunning,
    lastScanAt,
    globalEnabled: cfg.globalEnabled,
    totalConversations: cfg.conversations.length,
    enabledConversations: cfg.conversations.filter((c) => c.enabled).length,
  };
}

function pageAlive() {
  return Boolean(page && !page.isClosed());
}

// ---------------------------------------------------------------------------
// Page inspection
// ---------------------------------------------------------------------------

async function isLoggedIn() {
  if (!pageAlive()) return false;
  try {
    return await page.evaluate(() => {
      return Boolean(
        document.querySelector('#contact-search-input') ||
          document.querySelector('#conversationListId') ||
          document.querySelector('.conv-item') ||
          document.querySelector('#main-tab')
      );
    });
  } catch {
    return false;
  }
}

async function extractConversationsFromPage() {
  if (!pageAlive()) return [];
  return await page.evaluate(() => {
    const clean = (s) => (s || '').normalize('NFC').replace(/\s+/g, ' ').trim();
    const results = [];
    const seen = new Set();

    // Conversation list items only (never message bubbles)
    let items = Array.from(document.querySelectorAll('.conv-item'));
    if (items.length === 0) {
      items = Array.from(document.querySelectorAll('[id^="conv-item"], [data-id^="conv-"]'));
    }

    for (const el of items) {
      const nameEl =
        el.querySelector('.conv-item-title__name .truncate') ||
        el.querySelector('.conv-item-title__name') ||
        el.querySelector('.conv-title') ||
        el.querySelector('[class*="title"] .truncate') ||
        el.querySelector('[class*="item-title"]');

      const name = clean(nameEl ? nameEl.innerText || nameEl.getAttribute('title') : '');
      if (!name || name.length > 100) continue;

      const key = name.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);

      // Explicit Zalo Web unread badge classes only
      const badgeEl = el.querySelector(
        '.z-noti-badge, .conv-action__unread, .conv-unread, .unread-badge, .badge-unread'
      );
      let unread = false;
      if (badgeEl) {
        const text = clean(badgeEl.innerText);
        const style = window.getComputedStyle(badgeEl);
        if (style.display !== 'none' && style.visibility !== 'hidden') {
          if (!text || /\d+/.test(text) || /unread/i.test(String(badgeEl.className))) {
            unread = true;
          }
        }
      }
      if (
        (el.classList && el.classList.contains('unread')) ||
        el.querySelector('.conv-item-title.unread, .conv-item-title__name.unread')
      ) {
        unread = true;
      }

      const previewEl = el.querySelector(
        '.conv-message, .conv-item-body__main, [class*="conv-message"]'
      );
      const preview = clean(previewEl ? previewEl.innerText : '').slice(0, 120);

      results.push({ name, unread, preview });
    }
    return results;
  });
}

async function scanConversations() {
  if (!pageAlive()) {
    throw new Error('Trình duyệt Zalo chưa được mở.');
  }
  const logged = await isLoggedIn();
  if (!logged) {
    throw new Error('Bạn chưa đăng nhập Zalo Web (hãy quét mã QR trước).');
  }
  const items = await extractConversationsFromPage();
  const synced = store.syncScannedConversations(items);
  lastScanAt = new Date().toISOString();
  addLog('info', `Đã quét ${items.length} hội thoại từ Zalo Web.`);
  return { count: items.length, conversations: synced };
}

async function clickConversationByName(targetName) {
  if (!pageAlive()) return false;
  return await page.evaluate((nameToFind) => {
    const clean = (s) => (s || '').normalize('NFC').replace(/\s+/g, ' ').trim().toLowerCase();
    const target = clean(nameToFind);
    let items = Array.from(document.querySelectorAll('.conv-item'));
    if (items.length === 0) {
      items = Array.from(document.querySelectorAll('[id^="conv-item"], [data-id^="conv-"]'));
    }
    for (const el of items) {
      const nameEl =
        el.querySelector('.conv-item-title__name .truncate') ||
        el.querySelector('.conv-item-title__name') ||
        el.querySelector('.conv-title') ||
        el.querySelector('[class*="title"] .truncate');
      const current = clean(nameEl ? nameEl.innerText || nameEl.getAttribute('title') : '');
      if (current === target) {
        el.scrollIntoView({ block: 'center' });
        el.click();
        return true;
      }
    }
    return false;
  }, targetName);
}

async function readActiveChatHeader() {
  if (!pageAlive()) return '';
  try {
    return await page.evaluate(() => {
      const clean = (s) => (s || '').normalize('NFC').replace(/\s+/g, ' ').trim();
      const el =
        document.querySelector('#header .header-title') ||
        document.querySelector('.header-title') ||
        document.querySelector('header [class*="title"]');
      return clean(el ? el.innerText || el.getAttribute('title') : '');
    });
  } catch {
    return '';
  }
}

async function isActiveChat(expectedName) {
  const header = await readActiveChatHeader();
  return Boolean(header) && nameKey(header) === nameKey(expectedName);
}

/**
 * Make sure the open chat is `expectedName`.
 * - click=false: only verify (never touches the UI).
 * - click=true : click the conversation and wait up to ~2.5s for the header to match.
 */
async function ensureActiveChat(expectedName, { click = false } = {}) {
  if (!pageAlive()) return false;
  if (await isActiveChat(expectedName)) return true;
  if (!click) return false;
  const clicked = await clickConversationByName(expectedName);
  if (!clicked) return false;
  const deadline = Date.now() + ACTIVE_CHAT_WAIT_MS;
  while (Date.now() < deadline) {
    await sleep(250);
    if (await isActiveChat(expectedName)) return true;
  }
  return false;
}

/**
 * Read messages of the OPEN chat only (scoped to the message view container).
 * Returns { last, recent } where each message is
 *   { isMe, kind, type, text, label, sender, id, imgRef, imgKey }
 *  - kind  = 'text' | 'image' | 'sticker' | 'gif' | 'video' | 'file' | 'voice' | 'call' | 'recalled' | 'other'
 *  - type  = 'text' if it has readable text (incl. image captions), else 'media'
 *  - text  = caption / text content ('' for pure media)
 *  - label = short Vietnamese description for non-text kinds, e.g. "[file: baocao.pdf]"
 *  - imgRef = value of a data-zb-img attribute put on the <img> (images only, loaded)
 *  - last   = the real last bubble (never falls back to an older message)
 *  - recent = up to `limit` most recent messages of ANY kind (older → newer)
 * Returns null if the message container is not found.
 */
async function readChatSnapshot(limit = 8) {
  if (!pageAlive()) return null;
  return await page.evaluate((maxItems) => {
    const clean = (s) => (s || '').normalize('NFC').replace(/\s+/g, ' ').trim();
    const container =
      document.querySelector('#messageViewScroll') ||
      document.querySelector('#messageViewContainer') ||
      document.querySelector('.message-view__scroll__inner') ||
      document.querySelector('#messageView');
    if (!container) return null;

    document.querySelectorAll('[data-zb-img]').forEach((n) => n.removeAttribute('data-zb-img'));

    const BUBBLE_SEL = '.chat-message, [data-component="message-bubble"], .msg-item';
    let bubbles = Array.from(container.querySelectorAll(BUBBLE_SEL));
    // Keep innermost bubbles only (avoid counting wrapper + inner twice)
    bubbles = bubbles.filter((el) => !el.querySelector(BUBBLE_SEL));
    if (bubbles.length === 0) return { last: null, recent: [] };
    bubbles = bubbles.slice(-60);

    const SYSTEM_SEL =
      '.chat-date, .chat-noti, .chat-box-noti, [class*="system-msg"], [class*="sys-msg"], [class*="notify-msg"]';
    const RECALL_RE = /(tin nhắn đã (được|bị) thu hồi|đã thu hồi (một|1) tin nhắn|message (was|has been) (recalled|unsent))/i;
    const CALL_RE = /^(cuộc gọi|bạn đã bỏ lỡ cuộc gọi|cuộc gọi nhỡ|cuộc gọi thoại|cuộc gọi video|missed (voice|video)? ?call)/i;
    const META_SEL =
      '.card-send-time, .msg-time, [class*="send-time"], [class*="timestamp"], [class*="reaction"], [class*="sender-name"], .message-sender-name-content';
    const SKIP_IMG_RE = /(avatar|emoji|emoticon|icon|reaction|sticker|seen|status)/i;

    const has = (el, sel) => {
      try {
        return Boolean(el.matches(sel) || el.querySelector(sel));
      } catch {
        return false;
      }
    };
    const textOf = (node) => {
      if (!node) return '';
      const clone = node.cloneNode(true);
      clone.querySelectorAll(META_SEL).forEach((n) => n.remove());
      return clean(clone.innerText);
    };
    // Real photo = a loaded <img>, reasonably large, not an avatar/emoji/sticker
    const findPhoto = (el) => {
      const imgs = Array.from(el.querySelectorAll('img'));
      for (const img of imgs) {
        const hint = `${img.className || ''} ${img.parentElement ? img.parentElement.className || '' : ''} ${img.alt || ''}`;
        if (SKIP_IMG_RE.test(hint)) continue;
        const r = img.getBoundingClientRect();
        const w = Math.max(r.width, img.naturalWidth ? Math.min(img.naturalWidth, r.width || img.naturalWidth) : 0);
        if (w < 60 || r.height < 40) continue;
        return img;
      }
      return null;
    };

    let imgCounter = 0;
    const out = [];
    let carriedSender = '';
    for (const el of bubbles) {
      if (el.matches(SYSTEM_SEL) || el.closest(SYSTEM_SEL)) continue;

      const cls = typeof el.className === 'string' ? el.className : '';
      const isMe =
        /\bme\b/.test(cls) ||
        cls.includes('message-me') ||
        Boolean(el.closest('.me')) ||
        Boolean(el.querySelector('.me'));

      const group = el.closest('.chat-item, [class*="chat-item"], .msg-item') || el;
      const senderEl = group.querySelector(
        '.message-sender-name-content, .message-sender-name, [class*="sender-name"]'
      );
      let sender = isMe ? '' : clean(senderEl ? senderEl.innerText : '');
      if (!isMe) {
        if (sender) carriedSender = sender;
        else sender = carriedSender;
      } else {
        carriedSender = '';
      }

      const textEl =
        el.querySelector('.text-message__container') ||
        el.querySelector('[data-component="text-message"]') ||
        el.querySelector('.card--text') ||
        el.querySelector('.text');
      let text = textOf(textEl);

      // --- classify the bubble ---
      let kind = 'text';
      let label = '';
      let imgRef = '';
      let imgKey = '';
      const whole = textOf(el);

      if (RECALL_RE.test(text || whole)) {
        kind = 'recalled';
        label = '[tin nhắn đã thu hồi]';
        text = '';
      } else if (has(el, '[class*="call-msg"], [class*="call-message"], [class*="msg-call"]') || CALL_RE.test(text || whole)) {
        kind = 'call';
        label = `[cuộc gọi${whole ? `: ${whole.slice(0, 60)}` : ''}]`;
        text = '';
      } else if (has(el, 'audio, [class*="voice"], [class*="audio-msg"], [class*="record"]')) {
        kind = 'voice';
        label = '[tin nhắn thoại]';
      } else if (has(el, '[class*="sticker"]')) {
        kind = 'sticker';
        label = '[sticker]';
      } else if (has(el, '[class*="gif"]')) {
        kind = 'gif';
        label = '[ảnh GIF]';
      } else if (has(el, 'video, [class*="video-msg"], [class*="video-message"]')) {
        kind = 'video';
        label = '[video]';
      } else if (has(el, '[class*="file-message"], [class*="file-msg"], [class*="file-name"], [class*="file-info"]')) {
        kind = 'file';
        const nameEl = el.querySelector('[class*="file-name"], [class*="file-title"], [class*="file-info"] [class*="name"]');
        const fname = clean(nameEl ? nameEl.innerText : whole).slice(0, 80);
        label = `[file${fname ? `: ${fname}` : ''}]`;
        if (text === fname || (textEl && el.querySelector('[class*="file"]') && textEl.closest('[class*="file"]'))) text = '';
      } else {
        const photo = findPhoto(el);
        if (photo) {
          kind = 'image';
          label = '[ảnh]';
          if (photo.complete && photo.naturalWidth > 0) {
            imgRef = String(++imgCounter);
            photo.setAttribute('data-zb-img', imgRef);
            imgKey = String(photo.currentSrc || photo.src || '').slice(-48);
          } else {
            label = '[ảnh (chưa tải xong)]';
          }
        } else if (!text) {
          text = whole; // plain bubble without the usual text container
          if (!text) {
            kind = 'other';
            label = '[tin nhắn không phải chữ]';
          }
        }
      }

      const type = text ? 'text' : 'media';

      const idHolder = el.closest('[id^="bb_msg_id_"]');
      const id =
        el.id ||
        el.getAttribute('data-id') ||
        el.getAttribute('data-msg-id') ||
        (idHolder ? idHolder.id : '') ||
        '';

      out.push({ isMe, kind, type, text, label, sender, id, imgRef, imgKey });
    }

    if (out.length === 0) return { last: null, recent: [] };
    const last = out[out.length - 1];
    const recent = out.slice(-Math.max(1, maxItems));
    return { last, recent };
  }, limit);
}

/** Text used for the AI transcript: "[ảnh #2] caption", "[sticker]", "[file: a.pdf]"... */
function describeMessage(m, imageNo) {
  const tag = m.kind === 'image' && imageNo ? `[ảnh #${imageNo}]` : m.label;
  return [tag, m.text].filter(Boolean).join(' ').trim();
}

function msgSig(m) {
  if (!m) return '';
  return `${m.id || ''}::${m.kind || 'text'}::${m.text || ''}::${m.imgKey || ''}`;
}

/**
 * Screenshot the <img> elements tagged by readChatSnapshot (newest first, at most `max`).
 * Returns Map(imgRef -> { base64, mime }). Scrolls the chat back to the bottom afterwards.
 */
async function captureImages(messages, max) {
  const result = new Map();
  if (!pageAlive() || max <= 0) return result;
  const refs = messages.filter((m) => m.imgRef).map((m) => m.imgRef).reverse().slice(0, max);
  for (const ref of refs) {
    try {
      const handle = await page.$(`img[data-zb-img="${ref}"]`);
      if (!handle) continue;
      const box = await handle.boundingBox();
      if (!box || box.width < 20 || box.height < 20) continue;
      const base64 = await handle.screenshot({ type: 'jpeg', quality: 75, encoding: 'base64' });
      if (base64) result.set(ref, { base64, mime: 'image/jpeg' });
    } catch {
      // ignore single image failures
    }
  }
  if (refs.length > 0) {
    await page
      .evaluate(() => {
        const c =
          document.querySelector('#messageViewScroll') ||
          document.querySelector('#messageViewContainer') ||
          document.querySelector('.message-view__scroll__inner') ||
          document.querySelector('#messageView');
        if (c) c.scrollTop = c.scrollHeight;
      })
      .catch(() => {});
  }
  return result;
}

async function readLastMessage() {
  const snap = await readChatSnapshot(1);
  return snap ? snap.last : null;
}

async function readRecentMessages(limit) {
  const max = num(limit, num(store.getConfig().contextMessages, 8));
  const snap = await readChatSnapshot(max);
  return snap ? snap.recent : [];
}

// ---------------------------------------------------------------------------
// Sending
// ---------------------------------------------------------------------------

async function isInputFocused() {
  return await page.evaluate((sel) => {
    const input = document.querySelector(sel);
    const active = document.activeElement;
    return Boolean(input && active && (input === active || input.contains(active)));
  }, INPUT_SELECTOR);
}

/**
 * Type & send a reply into the open chat. Returns true only if Enter was pressed
 * in the right chat. Never clears a user draft.
 */
async function sendReplyMessage(friendName, replyText) {
  if (!pageAlive()) return false;

  if (!(await ensureActiveChat(friendName))) {
    addLog('warn', `Hủy gửi cho "${friendName}": khung chat đang mở không còn là hội thoại này.`);
    return false;
  }

  const input = await page.waitForSelector(INPUT_SELECTOR, { timeout: 8000 }).catch(() => null);
  if (!input) {
    addLog('warn', `Hủy gửi cho "${friendName}": không tìm thấy ô nhập tin nhắn.`);
    return false;
  }

  try {
    const draft = await input.evaluate((el) =>
      String(el.innerText || el.textContent || '')
        .replace(/[\u200B-\u200D\uFEFF]/g, '')
        .trim()
    );
    if (draft) {
      addLog(
        'warn',
        `Bỏ qua lượt gửi cho "${friendName}": ô nhập đang có nháp bạn đang gõ (không xóa nháp của bạn).`
      );
      return false;
    }

    await input.click();
  } finally {
    await input.dispose().catch(() => {});
  }

  // Re-check right before typing
  if (!(await ensureActiveChat(friendName))) {
    addLog('warn', `Hủy gửi cho "${friendName}": bạn đã chuyển sang chat khác trước khi bot gõ.`);
    return false;
  }

  const cfg = store.getConfig();
  const lineDelay = Math.min(200, Math.max(0, num(cfg.typingDelayMs, 30)));
  const lines = String(replyText || '').split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    if (lines[i]) {
      await page.keyboard.sendCharacter(lines[i]);
    }
    if (i < lines.length - 1) {
      await page.keyboard.down('Shift');
      await page.keyboard.press('Enter');
      await page.keyboard.up('Shift');
      if (lineDelay > 0) await sleep(lineDelay);
    }
  }
  await sleep(150);

  // Re-check right before pressing Enter
  if (!(await ensureActiveChat(friendName))) {
    addLog(
      'warn',
      `Hủy gửi cho "${friendName}": bạn đã chuyển sang chat khác trong lúc bot gõ (nội dung còn nằm ở ô nhập của "${friendName}").`
    );
    return false;
  }
  if (!(await isInputFocused())) {
    addLog(
      'warn',
      `Hủy gửi cho "${friendName}": ô nhập đã mất focus (bạn vừa thao tác trên Zalo). Nội dung chưa được gửi.`
    );
    return false;
  }

  await page.keyboard.press('Enter');
  return true;
}

// ---------------------------------------------------------------------------
// Anti-loop / rate-limit helpers
// ---------------------------------------------------------------------------

function collapse(s) {
  return String(s || '')
    .normalize('NFC')
    .replace(/\s+/g, ' ')
    .trim();
}

function looksLikeOwnBotMessage(text, cfg, conv) {
  const t = collapse(text);
  if (!t) return false;
  const sig = collapse(cfg.signature);
  if (sig && t.endsWith(sig)) return true;
  if (conv && conv.lastReply && collapse(conv.lastReply) === t) return true;
  return false;
}

function inCooldown(convId) {
  const until = cooldownUntil.get(convId);
  if (!until) return false;
  if (Date.now() < until) return true;
  cooldownUntil.delete(convId);
  return false;
}

function setCooldown(convId, ms = ERROR_COOLDOWN_MS) {
  cooldownUntil.set(convId, Date.now() + ms);
}

function isRateLimited(convId, cfg, friendName) {
  const max = Math.max(1, num(cfg.maxRepliesPerMinute, 6));
  const now = Date.now();
  const list = (replyTimestamps.get(convId) || []).filter((t) => now - t < RATE_WINDOW_MS);
  replyTimestamps.set(convId, list);
  if (list.length < max) return false;
  const lastWarn = rateWarnAt.get(convId) || 0;
  if (now - lastWarn > 30000) {
    rateWarnAt.set(convId, now);
    addLog(
      'warn',
      `Tạm dừng trả lời "${friendName}": đã đạt giới hạn ${max} tin/phút (chống spam).`
    );
  }
  return true;
}

function recordReplyHit(convId) {
  const list = replyTimestamps.get(convId) || [];
  list.push(Date.now());
  replyTimestamps.set(convId, list);
}

// ---------------------------------------------------------------------------
// Main cycle
// ---------------------------------------------------------------------------

async function processConversationCycle(gen) {
  if (busyLock || !pageAlive()) return;
  busyLock = true;
  const alive = () => gen === loopGen && !stopRequested && pageAlive();
  try {
    const logged = await isLoggedIn();
    if (!logged) {
      if (browserStatus === 'ready') {
        browserStatus = 'waiting_login';
        addLog('warn', 'Phiên đăng nhập Zalo không còn hoạt động, vui lòng quét mã QR lại.');
      }
      return;
    }
    if (browserStatus !== 'ready') {
      browserStatus = 'ready';
      addLog('success', 'Đã đăng nhập Zalo Web thành công!');
    }

    // Periodically sync sidebar conversations to keep the dashboard fresh
    const scanned = await extractConversationsFromPage();
    if (scanned.length > 0) {
      store.syncScannedConversations(scanned);
      lastScanAt = new Date().toISOString();
    }

    const cfg = store.getConfig();
    if (!cfg.globalEnabled || !alive()) return;

    const enabledKeys = new Set(cfg.conversations.filter((c) => c.enabled).map((c) => c.id));
    if (enabledKeys.size === 0) return;

    // 1. Unread conversations that are enabled
    const targets = [];
    const targetKeys = new Set();
    for (const item of scanned) {
      const key = nameKey(item.name);
      if (item.unread && enabledKeys.has(key) && !targetKeys.has(key)) {
        targets.push(item.name);
        targetKeys.add(key);
      }
    }

    // 1b. Chats where I typed the trigger myself (e.g. from my phone): not unread, but the
    //     sidebar preview changes to "Bạn: @bot ...". First sighting only records the preview,
    //     so old "@bot" messages are never answered after a restart.
    const ownTrigRe = triggerRegex(parseTriggerKeywords(cfg.triggerKeywords));
    for (const item of scanned) {
      const key = nameKey(item.name);
      if (!enabledKeys.has(key)) continue;
      const preview = item.preview || '';
      const seen = sidebarPreviewSeen.get(key);
      sidebarPreviewSeen.set(key, preview);
      if (seen === undefined || seen === preview || targetKeys.has(key)) continue;
      if (ownTrigRe && ownTrigRe.test(preview)) {
        targets.push(item.name);
        targetKeys.add(key);
      }
    }

    // 2. Currently open conversation (new messages while it's open don't show as unread)
    const activeHeader = await readActiveChatHeader();
    const activeKey = nameKey(activeHeader);
    if (activeHeader && enabledKeys.has(activeKey) && !targetKeys.has(activeKey)) {
      targets.push(activeHeader);
      targetKeys.add(activeKey);
    }

    for (const friendName of targets) {
      if (!alive()) break;
      if (!store.getConfig().globalEnabled) break;

      const conv = store.getConversationByName(friendName);
      if (!conv || !conv.enabled) continue;
      if (inCooldown(conv.id)) continue;

      const wasActive = await isActiveChat(friendName);
      if (!wasActive) {
        const ok = await ensureActiveChat(friendName, { click: true });
        if (!ok) continue; // header never matched → never read/send in the wrong chat
        await sleep(700); // let the message pane render
      }
      if (!alive()) break;

      const latestCfg = store.getConfig();
      const contextLimit = Math.max(1, num(latestCfg.contextMessages, 8));
      const snapshot = await readChatSnapshot(contextLimit);
      if (!snapshot || !snapshot.last) continue;

      // Make sure the snapshot belongs to the expected chat
      if (!(await isActiveChat(friendName))) continue;

      const lastMsg = snapshot.last;
      // I typed the trigger myself (@bot ...) → answer my own request
      let ownerSummon = false;
      if (lastMsg.isMe) {
        ownerSummon =
          lastMsg.type === 'text' &&
          Boolean(lastMsg.text) &&
          Boolean(ownTrigRe) &&
          ownTrigRe.test(lastMsg.text) &&
          !looksLikeOwnBotMessage(lastMsg.text, latestCfg, conv);
        if (!ownerSummon) {
          if (conv.needsAttention) store.setConversationAttention(conv.id, ''); // you replied yourself
          continue;
        }
      }
      // Reply to text, and to photos when image reading is on. Stickers, files, voice,
      // calls, recalled messages... only serve as context (never trigger a reply alone).
      const readImages = latestCfg.readImages !== false;
      const isPhoto = lastMsg.kind === 'image' && Boolean(lastMsg.imgRef);
      const replyable = (lastMsg.type === 'text' && lastMsg.text) || (readImages && isPhoto);
      if (!replyable) continue;

      const sig = msgSig(lastMsg);
      const legacySig = `${lastMsg.id || ''}::${lastMsg.text}`; // format used by older versions
      const prevSig = lastProcessedMessage.has(conv.id)
        ? lastProcessedMessage.get(conv.id)
        : conv.lastProcessedSig || '';
      if (prevSig === sig || (lastMsg.type === 'text' && prevSig === legacySig)) continue;

      if (lastMsg.text && looksLikeOwnBotMessage(lastMsg.text, latestCfg, conv)) continue;

      // "Only reply when summoned": look for a trigger in the sender's newest unanswered messages
      let summoned = ownerSummon;
      let trigRe = ownerSummon ? ownTrigRe : null;
      if (!ownerSummon && triggerRequired(conv, latestCfg)) {
        trigRe = triggerRegex(parseTriggerKeywords(latestCfg.triggerKeywords));
        const recentAll = Array.isArray(snapshot.recent) ? snapshot.recent : [];
        let lastMeIdx = -1;
        recentAll.forEach((m, i) => { if (m.isMe) lastMeIdx = i; });
        const senderKey = nameKey(lastMsg.sender || '');
        const burst = recentAll
          .slice(lastMeIdx + 1)
          .filter((m) => !m.isMe && nameKey(m.sender || '') === senderKey)
          .slice(-3);
        if (!burst.includes(lastMsg)) burst.push(lastMsg);
        summoned = Boolean(trigRe) && burst.some((m) => m.text && trigRe.test(m.text));
        if (!summoned) {
          // Not called → never reply, never call the AI (no cost); remember it so it isn't re-checked
          lastProcessedMessage.set(conv.id, sig);
          store.setConversationLastSig(conv.id, sig);
          continue;
        }
      }
      if (isRateLimited(conv.id, latestCfg, friendName)) continue;

      // Double-check toggle wasn't turned off
      if (!store.getConfig().globalEnabled) break;
      const convCheck = store.getConversationByName(friendName);
      if (!convCheck || !convCheck.enabled) continue;

      const recent = Array.isArray(snapshot.recent) ? snapshot.recent : [];

      // Capture the newest photos (current message first) to send to a vision model
      const maxImages = readImages ? Math.max(0, num(latestCfg.maxImagesPerReply, 2)) : 0;
      const captured = maxImages > 0 ? await captureImages(recent, maxImages) : new Map();
      const imageNo = new Map(); // imgRef -> #n (in chronological order)
      const images = [];
      for (const m of recent) {
        if (m.imgRef && captured.has(m.imgRef)) {
          imageNo.set(m.imgRef, images.length + 1);
          images.push(captured.get(m.imgRef));
        }
      }
      if (isPhoto && !captured.has(lastMsg.imgRef) && !lastMsg.text) {
        addLog('warn', `Không chụp được ảnh "${friendName}" vừa gửi, bỏ qua lượt này.`);
        setCooldown(conv.id);
        continue;
      }
      if (!(await isActiveChat(friendName))) continue; // user switched chat during capture

      const history = recent
        .slice(0, -1) // the last message is the current one
        .slice(-contextLimit)
        .map((m) => ({
          role: m.isMe ? 'assistant' : 'user',
          sender: m.isMe ? '' : m.sender || friendName,
          text: describeMessage(m, imageNo.get(m.imgRef)),
        }))
        .filter((h) => h.text);
      let currentText = describeMessage(lastMsg, imageNo.get(lastMsg.imgRef));
      if (summoned && trigRe) {
        currentText = stripTrigger(currentText, trigRe) || '(chỉ gọi bot, không kèm nội dung)';
        for (const h of history) if (h.role === 'user' || ownerSummon) h.text = stripTrigger(h.text, trigRe) || h.text;
      }

      const fromWho = ownerSummon
        ? ' (chính bạn)'
        : lastMsg.sender && nameKey(lastMsg.sender) !== nameKey(friendName)
          ? ` (${lastMsg.sender})`
          : '';
      const imgInfo = images.length ? `, ${images.length} ảnh` : '';
      addLog(
        'info',
        `${ownerSummon ? 'Bạn gọi bot — ' : summoned ? 'Được gọi bằng cú pháp — ' : ''}Tin nhắn mới từ "${friendName}"${fromWho}: ${currentText} [ngữ cảnh: ${history.length} tin trước${imgInfo}]`
      );

      let aiResult;
      try {
        aiResult = await aihay.generateReply({
          friendName,
          senderName: ownerSummon ? '' : lastMsg.sender || friendName,
          message: currentText,
          customPrompt: convCheck.customPrompt,
          history,
          images,
          summoned,
          ownerSummon,
        });
        if (aiResult.fallbackFrom && Date.now() - lastFallbackWarnAt > 2 * 60 * 1000) {
          lastFallbackWarnAt = Date.now();
          addLog(
            'warn',
            `${aiResult.fallbackReason} Đang dùng model dự phòng "${aiResult.model}".`
          );
        }
        if (aiResult.imagesSkipped) {
          addLog(
            'warn',
            `Model "${aiResult.model}" không đọc được ảnh, AI chỉ thấy mô tả [ảnh]. Hãy chọn model có hỗ trợ vision (vd: aihay/hayvl-1, openai/gpt-*).`
          );
        }
      } catch (err) {
        setCooldown(conv.id);
        addLog(
          'error',
          `Lỗi gọi AI Hay cho "${friendName}": ${err.message} (tạm bỏ qua ${ERROR_COOLDOWN_MS / 1000}s)`
        );
        continue;
      }

      // AI chose not to answer (not sure / needs my own decision / not addressed to me...)
      if (aiResult.skipped) {
        lastProcessedMessage.set(conv.id, sig);
        store.setConversationLastSig(conv.id, sig);
        store.setConversationAttention(conv.id, aiResult.skipReason || 'AI không chắc chắn');
        const costText =
          typeof aiResult.costVnd === 'number' ? ` (~${aiResult.costVnd.toFixed(4)} đ)` : '';
        addLog(
          'info',
          `Không trả lời "${friendName}": ${aiResult.skipReason || 'AI không chắc chắn'} — để bạn tự trả lời.${costText}`,
          { skipped: true, model: aiResult.model }
        );
        continue;
      }

      // Optional natural delay before replying
      const delayMs = Math.max(0, num(store.getConfig().replyDelayMs, 1200));
      if (delayMs > 0) await sleep(delayMs);
      if (!alive()) break;

      // Final safety checks before typing / pressing Enter
      if (!store.getConfig().globalEnabled) {
        addLog('warn', `Đã tắt auto-reply trước khi gửi cho "${friendName}".`);
        break;
      }
      const finalConvCheck = store.getConversationByName(friendName);
      if (!finalConvCheck || !finalConvCheck.enabled) {
        addLog('warn', `Đã tắt auto-chat cho "${friendName}" trước khi gửi.`);
        continue;
      }

      // New messages arrived while the AI was writing → this reply is stale.
      // Don't mark as processed: next cycle answers everything together with full context.
      if (await isActiveChat(friendName)) {
        const fresh = await readChatSnapshot(1).catch(() => null);
        const freshLast = fresh && fresh.last;
        if (freshLast && freshLast.isMe && !(ownerSummon && msgSig(freshLast) === sig)) {
          addLog('info', `Bạn vừa tự trả lời "${friendName}", bot bỏ qua câu đã soạn.`);
          continue;
        }
        if (freshLast && (freshLast.type === 'text' || freshLast.kind === 'image')) {
          if (msgSig(freshLast) !== sig) {
            addLog('info', `"${friendName}" vừa nhắn thêm, bỏ câu trả lời cũ để trả lời gộp ở lượt sau.`);
            continue;
          }
        }
      }

      if (ownTrigRe && ownTrigRe.test(aiResult.text)) {
        aiResult.text = stripTrigger(aiResult.text, ownTrigRe);
        if (!aiResult.text) {
          lastProcessedMessage.set(conv.id, sig);
          store.setConversationLastSig(conv.id, sig);
          continue;
        }
      }

      let sent = false;
      try {
        sent = await sendReplyMessage(friendName, aiResult.text);
      } catch (err) {
        addLog('error', `Lỗi khi gửi tin cho "${friendName}": ${err.message}`);
        sent = false;
      }
      if (!sent) {
        setCooldown(conv.id);
        continue;
      }

      // Mark as processed ONLY after a successful send
      lastProcessedMessage.set(conv.id, sig);
      store.setConversationLastSig(conv.id, sig);
      store.setConversationAttention(conv.id, '');
      recordReplyHit(conv.id);
      store.recordReply(friendName, currentText, aiResult.text);

      const costText =
        typeof aiResult.costVnd === 'number' ? ` (~${aiResult.costVnd.toFixed(4)} đ)` : '';
      addLog('success', `Đã trả lời "${friendName}": ${aiResult.text}${costText}`, {
        model: aiResult.model,
        costVnd: aiResult.costVnd,
      });

      await sleep(1000);
    }
  } catch (err) {
    lastError = err.message;
    addLog('error', `Lỗi vòng lặp kiểm tra Zalo: ${err.message}`);
  } finally {
    busyLock = false;
  }
}

async function startPollingLoop() {
  const myGen = ++loopGen; // any older loop will notice and exit
  loopRunning = true;
  try {
    while (myGen === loopGen && !stopRequested && browser && browser.connected) {
      await processConversationCycle(myGen);
      if (myGen !== loopGen) break;
      const waitMs = Math.max(1500, num(store.getConfig().checkIntervalMs, 4000));
      await sleep(waitMs);
    }
  } finally {
    if (myGen === loopGen) loopRunning = false;
  }
}

// ---------------------------------------------------------------------------
// Browser lifecycle
// ---------------------------------------------------------------------------

async function isBlankZaloPage() {
  if (!pageAlive()) return false;
  try {
    return await page.evaluate(() => {
      const url = location.href;
      if (!url.includes('chat.zalo.me')) return false;
      const app = document.querySelector('#app');
      const bodyText = (document.body ? document.body.innerText : '').trim();
      const hasLogin = Boolean(
        document.querySelector('#contact-search-input') ||
          document.querySelector('#conversationListId') ||
          document.querySelector('.conv-item') ||
          document.querySelector('#main-tab')
      );
      if (hasLogin) return false;
      if (!bodyText && (!app || app.style.display === 'none' || app.children.length === 0)) {
        return true;
      }
      return false;
    });
  } catch {
    return false;
  }
}

async function openLoginPage() {
  if (!pageAlive()) {
    throw new Error('Trình duyệt Zalo chưa được mở.');
  }
  addLog('info', 'Đang chuyển sang trang đăng nhập QR của Zalo (id.zalo.me)...');
  await page.goto(ZALO_LOGIN_URL, {
    waitUntil: 'domcontentloaded',
    timeout: 60000,
  });
  browserStatus = 'waiting_login';
  return getStatus();
}

function isChromeNotFoundError(err) {
  const msg = String((err && err.message) || '');
  if (/already running|user data dir|userDataDir|SingletonLock|ProcessSingleton|profile/i.test(msg)) {
    return false;
  }
  return /could not find|unable to find|not found at|executable doesn't exist|no such file|ENOENT|not installed/i.test(
    msg
  );
}

function attachPageHandlers(p) {
  if (!p || attachedPages.has(p)) return;
  attachedPages.add(p);
  p.on('close', async () => {
    if (page !== p) return;
    page = null;
    const b = browser;
    if (!b || !b.connected) return;
    try {
      const pages = (await b.pages()).filter((x) => !x.isClosed());
      const alt = pages.find((x) => /zalo\.me/.test(x.url())) || pages[0];
      if (alt && browser === b) {
        page = alt;
        attachPageHandlers(alt);
        if (!/chat\.zalo\.me/.test(alt.url())) browserStatus = 'waiting_login';
        addLog('warn', 'Tab Zalo Web đã bị đóng, bot chuyển sang tab còn mở của trình duyệt.');
      } else if (browser === b) {
        browserStatus = 'error';
        lastError = 'Tab Zalo Web đã bị đóng.';
        addLog('warn', 'Tab Zalo Web đã bị đóng. Hãy bấm "Dừng" rồi "Mở Zalo Web" lại.');
      }
    } catch {
      // browser is probably closing; the 'disconnected' handler takes care of it
    }
  });
}

async function launchBrowserInternal() {
  const myLaunch = ++launchToken;
  browserStatus = 'launching';
  lastError = null;
  stopRequested = false;
  addLog('info', 'Đang mở trình duyệt Zalo Web...');

  try {
    const userDataDir = path.join(__dirname, '..', 'user_data_chrome');
    const launchOpts = {
      headless: false,
      userDataDir,
      defaultViewport: null,
      ignoreDefaultArgs: ['--enable-automation'],
      args: [
        '--start-maximized',
        '--disable-blink-features=AutomationControlled',
        '--disable-background-timer-throttling',
        '--disable-backgrounding-occluded-windows',
        '--disable-renderer-backgrounding',
      ],
    };

    let b;
    try {
      b = await puppeteer.launch({ ...launchOpts, channel: 'chrome' });
    } catch (chromeErr) {
      if (!isChromeNotFoundError(chromeErr)) {
        // e.g. profile lock: never fall back (protects the logged-in session)
        throw new Error(
          `Không mở được Chrome: ${chromeErr.message}. Nếu hồ sơ "user_data_chrome" đang được một cửa sổ Chrome khác sử dụng, hãy đóng cửa sổ đó rồi thử lại.`
        );
      }
      addLog('warn', 'Không tìm thấy Chrome hệ thống, chuyển sang Chromium mặc định của Puppeteer...');
      b = await puppeteer.launch(launchOpts);
    }

    // stopBrowser() was called while launching → discard this browser
    if (myLaunch !== launchToken) {
      await b.close().catch(() => {});
      return getStatus();
    }

    browser = b;
    b.on('disconnected', () => {
      if (browser !== b) return; // stale handler from an old browser
      browser = null;
      page = null;
      loopGen++;
      loopRunning = false;
      browserStatus = 'stopped';
      addLog('warn', 'Trình duyệt Zalo đã đóng.');
    });

    const pages = await b.pages();
    page = pages.length > 0 ? pages[0] : await b.newPage();
    attachPageHandlers(page);

    await page.goto(ZALO_CHAT_URL, {
      waitUntil: 'domcontentloaded',
      timeout: 60000,
    });

    // Give Zalo Web a moment to initialize and check existing session
    await sleep(3500);
    if (myLaunch !== launchToken || browser !== b) {
      return getStatus();
    }

    let logged = await isLoggedIn();
    if (!logged && (await isBlankZaloPage())) {
      addLog(
        'warn',
        'Trang chat.zalo.me bị trắng (chưa tự chuyển hướng), đang tự chuyển sang trang đăng nhập QR...'
      );
      await openLoginPage();
      if (myLaunch !== launchToken || browser !== b) {
        return getStatus();
      }
      logged = await isLoggedIn();
    }

    browserStatus = logged ? 'ready' : 'waiting_login';
    if (logged) {
      addLog('success', 'Đã đăng nhập sẵn Zalo Web!');
    } else {
      addLog('info', 'Vui lòng quét mã QR trên cửa sổ trình duyệt để đăng nhập Zalo.');
    }

    // Start polling loop in background (no await); generation counter prevents duplicates
    startPollingLoop().catch((err) => {
      addLog('error', `Vòng lặp bot gặp lỗi: ${err.message}`);
    });

    return getStatus();
  } catch (err) {
    if (myLaunch !== launchToken) {
      // Launch was cancelled by stopBrowser(); not an error
      return getStatus();
    }
    browserStatus = 'error';
    lastError = err.message;
    addLog('error', `Không mở được trình duyệt: ${err.message}`);
    throw err;
  }
}

async function startBrowser() {
  if (launchPromise) {
    addLog('info', 'Trình duyệt Zalo đang được mở, vui lòng chờ...');
    return launchPromise;
  }
  if (browser && browser.connected) {
    addLog('info', 'Trình duyệt Zalo đang chạy sẵn.');
    if (pageAlive()) {
      await page.bringToFront().catch(() => {});
      if (await isBlankZaloPage()) {
        await openLoginPage();
      }
    }
    if (!loopRunning) {
      startPollingLoop().catch((err) => addLog('error', `Vòng lặp bot gặp lỗi: ${err.message}`));
    }
    return getStatus();
  }

  launchPromise = launchBrowserInternal().finally(() => {
    launchPromise = null;
  });
  return launchPromise;
}

async function stopBrowser() {
  stopRequested = true;
  loopGen++; // invalidate the running loop
  launchToken++; // invalidate an in-flight launch
  const b = browser;
  browser = null;
  page = null;
  loopRunning = false;
  if (b) {
    try {
      await b.close();
    } catch {
      // ignore
    }
  }
  browserStatus = 'stopped';
  addLog('info', 'Đã dừng trình duyệt Zalo.');
  return getStatus();
}

module.exports = {
  getStatus,
  getLogs,
  clearLogs,
  addLog,
  startBrowser,
  stopBrowser,
  openLoginPage,
  scanConversations,
  readLastMessage,
  readRecentMessages,
  // test hooks (no effect on normal operation)
  _test: { parseTriggerKeywords, triggerRegex, stripTrigger, triggerRequired,
    setPage: (p) => {
      page = p;
    },
    readChatSnapshot,
    captureImages,
    describeMessage,
  },
};
