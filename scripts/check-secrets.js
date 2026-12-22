#!/usr/bin/env node
/**
 * Pre-commit guard: blocks commits that contain secrets or personal data.
 * Runs automatically via .githooks/pre-commit (enabled with: git config core.hooksPath .githooks).
 * Manual run: node scripts/check-secrets.js          (checks staged files)
 *             node scripts/check-secrets.js --all    (checks every tracked file)
 *
 * It never prints secret values — only the file, line and what kind of data was found.
 */
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const git = (args, opts = {}) =>
  execFileSync('git', args, { cwd: ROOT, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, ...opts });

// Files that must never be committed
const FORBIDDEN_PATHS = [
  { re: /(^|\/)\.env$/, why: 'file .env (API key)' },
  { re: /(^|\/)\.env\.(?!example$)[^/]+$/, why: 'file .env.* (bí mật)' },
  { re: /(^|\/)config\.json(\..*)?$/, why: 'config.json (hội thoại, mật khẩu đã băm, API key)' },
  { re: /(^|\/)user_data(_chrome)?\//, why: 'hồ sơ trình duyệt (phiên đăng nhập Zalo)' },
  { re: /\.(pem|key|p12|pfx)$/i, why: 'file chứng chỉ / khóa riêng' },
  { re: /(^|\/)(cookies?|session)[^/]*\.(json|txt|db)$/i, why: 'file cookie / phiên đăng nhập' },
];

// Generic secret patterns
const PATTERNS = [
  { re: /\bsk-[A-Za-z0-9_-]{16,}/, why: 'API key dạng sk-...' },
  { re: /scrypt\$\d+\$\d+\$\d+\$[A-Za-z0-9+/=]{8,}\$/, why: 'mật khẩu đã băm (scrypt)' },
  { re: /-----BEGIN [A-Z ]*PRIVATE KEY-----/, why: 'khóa riêng (private key)' },
  { re: /\bBearer\s+[A-Za-z0-9._-]{20,}/, why: 'token Bearer' },
  { re: /\b(ghp|gho|github_pat)_[A-Za-z0-9_]{20,}/, why: 'GitHub token' },
  { re: /\bAKIA[0-9A-Z]{16}\b/, why: 'AWS access key' },
  { re: /\bAIza[0-9A-Za-z_-]{30,}/, why: 'Google API key' },
  { re: /\bAQ\.[0-9A-Za-z_-]{30,}/, why: 'Google API key (dạng AQ.)' },
  {
    re: /\b(api[_-]?key|secret|password|passwd|token)\b\s*[:=]\s*["'][^"'\s]{12,}["']/i,
    why: 'giá trị bí mật gán cứng trong code',
  },
];

// Emails are personal data; allow obvious placeholders / bot addresses
const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
const EMAIL_ALLOW = /@(example\.(com|org|net)|anthropic\.com|users\.noreply\.github\.com|test\.local)$/i;

const SKIP_CONTENT = new Set(['package-lock.json']); // generated, full of hashes/URLs
const COMMON_WORDS = new Set(['zalo', 'test', 'admin', 'user', 'bạn', 'nhóm', 'group']);

function loadLocalSecrets() {
  const values = [];
  const envPath = path.join(ROOT, '.env');
  if (fs.existsSync(envPath)) {
    for (const line of fs.readFileSync(envPath, 'utf8').split(/\r?\n/)) {
      const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/i);
      if (!m) continue;
      const val = m[2].replace(/^["']|["']$/g, '').trim();
      if (/KEY|TOKEN|SECRET|PASS/i.test(m[1]) && val.length >= 8) values.push({ val, why: `giá trị ${m[1]} trong .env` });
    }
  }
  const cfgPath = path.join(ROOT, 'config.json');
  const names = [];
  if (fs.existsSync(cfgPath)) {
    try {
      const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
      if (cfg.aihayApiKey && cfg.aihayApiKey.length >= 8) values.push({ val: cfg.aihayApiKey, why: 'API key trong config.json' });
      if (cfg.googleApiKey && cfg.googleApiKey.length >= 8) values.push({ val: cfg.googleApiKey, why: 'Google API key trong config.json' });
      if (cfg.dashboardPasswordHash) values.push({ val: cfg.dashboardPasswordHash, why: 'mật khẩu đã băm' });
      for (const c of cfg.conversations || []) {
        const n = String(c.name || '').trim();
        if (n.length >= 4 && !COMMON_WORDS.has(n.toLowerCase())) names.push(n);
      }
    } catch {
      // unreadable config: skip name checks
    }
  }
  return { values, names };
}

function listFiles(all) {
  const out = all
    ? git(['ls-files'])
    : git(['diff', '--cached', '--name-only', '--diff-filter=ACMR']);
  return out.split('\n').map((s) => s.trim()).filter(Boolean);
}

function readContent(file, all) {
  try {
    return all ? fs.readFileSync(path.join(ROOT, file), 'utf8') : git(['show', `:${file}`]);
  } catch {
    return '';
  }
}

function main() {
  const all = process.argv.includes('--all');
  const files = listFiles(all);
  const { values, names } = loadLocalSecrets();
  const problems = [];

  for (const file of files) {
    const norm = file.replace(/\\/g, '/');
    for (const rule of FORBIDDEN_PATHS) {
      if (rule.re.test(norm)) problems.push(`${norm}: không được commit ${rule.why}`);
    }
    if (SKIP_CONTENT.has(path.basename(norm)) || norm === 'scripts/check-secrets.js') continue;

    const content = readContent(norm, all);
    if (!content || content.includes('\u0000')) continue; // empty or binary
    const lines = content.split(/\r?\n/);

    lines.forEach((line, i) => {
      const where = `${norm}:${i + 1}`;
      for (const { val, why } of values) if (line.includes(val)) problems.push(`${where}: chứa ${why}`);
      for (const p of PATTERNS) if (p.re.test(line)) problems.push(`${where}: nghi là ${p.why}`);
      for (const email of line.match(EMAIL_RE) || []) {
        if (!EMAIL_ALLOW.test(email)) problems.push(`${where}: chứa địa chỉ email (dữ liệu cá nhân)`);
      }
      for (const n of names) if (line.includes(n)) problems.push(`${where}: chứa tên hội thoại Zalo thật của bạn`);
    });
  }

  if (problems.length) {
    console.error('\n[check-secrets] ĐÃ CHẶN COMMIT — phát hiện thông tin nhạy cảm:');
    for (const p of Array.from(new Set(problems))) console.error(`  - ${p}`);
    console.error('\nHãy gỡ các thông tin trên (hoặc bỏ file khỏi commit: git restore --staged <file>) rồi commit lại.\n');
    process.exit(1);
  }
  console.log(`[check-secrets] OK — đã kiểm tra ${files.length} file, không thấy thông tin nhạy cảm.`);
}

main();
