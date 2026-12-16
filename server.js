'use strict';

/**
 * 職員向けお知らせポータル サーバー
 * 外部パッケージ不要（Node.js 18 以上）
 *
 * 環境変数:
 *   PORT            待ち受けポート（既定: 3000）
 *   ADMIN_PASSWORD  管理者パスワード（未設定時は起動時に警告し "admin" を使用）
 *   STAFF_PASSWORD  職員共通パスワード（設定するとお知らせの閲覧にログインが必要になる）
 *   DATA_FILE       お知らせ保存先 JSON（既定: data/announcements.json）
 *   CONFIG_FILE     設定ファイル（既定: config.json。無ければ config.example.json）
 *   LOAD_SAMPLE     "1" のとき、データが空の初回起動時にダミーデータを読み込む（動作確認用）
 *
 * 院内の実データ（お知らせ・設定）は Git 管理外のファイルにのみ保存されます。
 */

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = Number(process.env.PORT) || 3000;
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || 'admin';
const STAFF_PASSWORD = process.env.STAFF_PASSWORD || '';
const DATA_FILE = process.env.DATA_FILE || path.join(__dirname, 'data', 'announcements.json');
const SAMPLE_FILE = path.join(__dirname, 'data', 'sample.json');
const CONFIG_FILE = process.env.CONFIG_FILE || path.join(__dirname, 'config.json');
const CONFIG_EXAMPLE_FILE = path.join(__dirname, 'config.example.json');
const PUBLIC_DIR = path.join(__dirname, 'public');
const SESSION_TTL_MS = { admin: 8 * 60 * 60 * 1000, staff: 12 * 60 * 60 * 1000 }; // 管理者8時間・職員12時間
const LOGIN_MAX_FAILURES = 10; // 同じ端末からの連続失敗の上限
const LOGIN_LOCK_MS = 15 * 60 * 1000; // 上限に達したら15分間ログインを受け付けない
const MAX_BODY_BYTES = 200 * 1024;

const PRIORITIES = ['通常', '重要', '緊急'];

// ---------- 設定 ----------

function loadConfig() {
  const file = fs.existsSync(CONFIG_FILE) ? CONFIG_FILE : CONFIG_EXAMPLE_FILE;
  const cfg = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (file === CONFIG_EXAMPLE_FILE) {
    console.warn('[案内] config.json が無いため config.example.json の内容で起動しています。config.json を作成して院内向けに設定してください。');
  }
  if (!Array.isArray(cfg.categories) || cfg.categories.length === 0) {
    throw new Error(`${path.basename(file)} の categories が空です。`);
  }
  return {
    siteName: String(cfg.siteName || '職員ポータル'),
    footerText: String(cfg.footerText || ''),
    categories: cfg.categories.map(String),
  };
}

const CONFIG = loadConfig();
const CATEGORIES = CONFIG.categories;

if (!process.env.ADMIN_PASSWORD) {
  console.warn('[警告] ADMIN_PASSWORD が未設定のため、初期パスワード "admin" を使用しています。本番運用前に必ず設定してください。');
}
if (!STAFF_PASSWORD) {
  console.warn('[案内] STAFF_PASSWORD が未設定のため、お知らせはログインなしで閲覧できます。');
}

// ---------- データ保存 ----------

function loadAnnouncements() {
  try {
    return JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
  } catch (e) {
    if (e.code !== 'ENOENT') throw e;
    // 既定では空の状態から開始。LOAD_SAMPLE=1 のときだけダミーデータを入れる
    const initial = process.env.LOAD_SAMPLE === '1' ? JSON.parse(fs.readFileSync(SAMPLE_FILE, 'utf8')) : [];
    saveAnnouncements(initial);
    return initial;
  }
}

function saveAnnouncements(list) {
  fs.mkdirSync(path.dirname(DATA_FILE), { recursive: true });
  const tmp = DATA_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(list, null, 2), 'utf8');
  fs.renameSync(tmp, DATA_FILE); // 書き込み途中で壊れないよう一時ファイル経由で置き換え
}

let announcements = loadAnnouncements();

// ---------- セッション ----------

const sessions = new Map(); // token -> { role: 'admin' | 'staff', expiresAt }

function createSession(role) {
  const token = crypto.randomBytes(32).toString('hex');
  sessions.set(token, { role, expiresAt: Date.now() + SESSION_TTL_MS[role] });
  return token;
}

function sessionCookie(token, role) {
  return `portal_session=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${SESSION_TTL_MS[role] / 1000}`;
}

function parseCookies(req) {
  const out = {};
  (req.headers.cookie || '').split(';').forEach((part) => {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  });
  return out;
}

/** ログイン中の役割を返す（'admin' / 'staff' / null） */
function getRole(req) {
  const token = parseCookies(req).portal_session;
  if (!token) return null;
  const s = sessions.get(token);
  if (!s || s.expiresAt < Date.now()) {
    sessions.delete(token);
    return null;
  }
  return s.role;
}

// ---------- ログイン試行の制限（パスワードの総当たり対策） ----------

const loginFailures = new Map(); // ip -> { count, lockedUntil }

function clientIp(req) {
  return req.socket.remoteAddress || 'unknown';
}

function isLocked(req) {
  const f = loginFailures.get(clientIp(req));
  return Boolean(f && f.lockedUntil > Date.now());
}

function recordFailure(req) {
  const ip = clientIp(req);
  const f = loginFailures.get(ip) || { count: 0, lockedUntil: 0 };
  f.count += 1;
  if (f.count >= LOGIN_MAX_FAILURES) {
    f.count = 0;
    f.lockedUntil = Date.now() + LOGIN_LOCK_MS;
  }
  loginFailures.set(ip, f);
}

/** パスワードを照合してセッションを発行する（管理者・職員共通の処理） */
async function handleLogin(req, res, role, expected) {
  if (isLocked(req)) {
    return sendJson(res, 429, { error: 'ログインの失敗が続いたため、しばらく時間をおいてから再度お試しください。' });
  }
  const body = await readJsonBody(req);
  if (!expected || !safeEqual(body.password || '', expected)) {
    recordFailure(req);
    return sendJson(res, 401, { error: 'パスワードが違います。' });
  }
  loginFailures.delete(clientIp(req));
  const old = parseCookies(req).portal_session;
  if (old) sessions.delete(old);
  const token = createSession(role);
  return sendJson(res, 200, { ok: true }, { 'Set-Cookie': sessionCookie(token, role) });
}

function safeEqual(a, b) {
  const ha = crypto.createHash('sha256').update(String(a)).digest();
  const hb = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(ha, hb);
}

// ---------- 入力検証 ----------

function validateAnnouncement(input) {
  const errors = [];
  const title = String(input.title || '').trim();
  const body = String(input.body || '').trim();
  const category = String(input.category || '');
  const priority = String(input.priority || '通常');
  const department = String(input.department || '').trim();
  const pinned = Boolean(input.pinned);
  const expiresAt = input.expiresAt ? String(input.expiresAt) : '';

  if (!title) errors.push('タイトルを入力してください。');
  if (title.length > 120) errors.push('タイトルは120文字以内で入力してください。');
  if (!body) errors.push('本文を入力してください。');
  if (body.length > 20000) errors.push('本文は20000文字以内で入力してください。');
  if (!CATEGORIES.includes(category)) errors.push('カテゴリが不正です。');
  if (!PRIORITIES.includes(priority)) errors.push('重要度が不正です。');
  if (department.length > 60) errors.push('発信部署は60文字以内で入力してください。');
  if (expiresAt && !/^\d{4}-\d{2}-\d{2}$/.test(expiresAt)) errors.push('掲載期限の形式が不正です。');

  return { errors, value: { title, body, category, priority, department, pinned, expiresAt } };
}

function isActive(a) {
  if (!a.expiresAt) return true;
  const today = new Date().toISOString().slice(0, 10);
  return a.expiresAt >= today;
}

// ---------- HTTP ユーティリティ ----------

function sendJson(res, status, data, headers = {}) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...headers });
  res.end(JSON.stringify(data));
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY_BYTES) {
        reject(Object.assign(new Error('リクエストが大きすぎます。'), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      try {
        resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {});
      } catch {
        reject(Object.assign(new Error('JSON の形式が不正です。'), { status: 400 }));
      }
    });
    req.on('error', reject);
  });
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

function serveStatic(req, res, pathname) {
  const rel = pathname === '/' ? '/index.html' : pathname;
  const file = path.normalize(path.join(PUBLIC_DIR, rel));
  if (!file.startsWith(PUBLIC_DIR + path.sep)) {
    res.writeHead(403);
    return res.end();
  }
  fs.readFile(file, (err, buf) => {
    if (err) {
      // SPA のためルート以外も index.html を返す
      return fs.readFile(path.join(PUBLIC_DIR, 'index.html'), (e2, html) => {
        if (e2) {
          res.writeHead(404);
          return res.end('Not Found');
        }
        res.writeHead(200, { 'Content-Type': MIME['.html'] });
        res.end(html);
      });
    }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream' });
    res.end(buf);
  });
}

// ---------- API ----------

async function handleApi(req, res, pathname, query) {
  const role = getRole(req);
  const admin = role === 'admin';
  const canView = admin || role === 'staff' || !STAFF_PASSWORD; // 職員パスワード未設定なら誰でも閲覧可
  const m = pathname.match(/^\/api\/announcements\/([\w-]+)$/);

  if (pathname === '/api/meta' && req.method === 'GET') {
    return sendJson(res, 200, {
      ...CONFIG,
      priorities: PRIORITIES,
      isAdmin: admin,
      loggedIn: Boolean(role),
      staffLoginRequired: Boolean(STAFF_PASSWORD),
      canView,
    });
  }

  if (pathname === '/api/login' && req.method === 'POST') {
    return handleLogin(req, res, 'admin', ADMIN_PASSWORD);
  }

  if (pathname === '/api/staff-login' && req.method === 'POST') {
    return handleLogin(req, res, 'staff', STAFF_PASSWORD);
  }

  if (pathname === '/api/logout' && req.method === 'POST') {
    sessions.delete(parseCookies(req).portal_session);
    return sendJson(res, 200, { ok: true }, { 'Set-Cookie': 'portal_session=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0' });
  }

  // 職員ログインが必要な設定で未ログインなら、お知らせは返さない
  if (!canView) {
    return sendJson(res, 401, { error: 'ログインしてください。', reason: 'staff_login_required' });
  }

  if (pathname === '/api/announcements' && req.method === 'GET') {
    // 管理者は ?all=1 で期限切れも含めて取得できる
    const includeExpired = admin && query.get('all') === '1';
    const list = announcements.filter((a) => includeExpired || isActive(a));
    return sendJson(res, 200, list);
  }

  if (m && req.method === 'GET') {
    const item = announcements.find((a) => a.id === m[1]);
    if (!item || (!admin && !isActive(item))) return sendJson(res, 404, { error: 'お知らせが見つかりません。' });
    return sendJson(res, 200, item);
  }

  // 以降は管理者のみ
  if (!admin && ['POST', 'PUT', 'DELETE'].includes(req.method)) {
    return sendJson(res, 401, { error: '管理者としてログインしてください。' });
  }

  if (pathname === '/api/announcements' && req.method === 'POST') {
    const { errors, value } = validateAnnouncement(await readJsonBody(req));
    if (errors.length) return sendJson(res, 400, { error: errors.join('\n') });
    const now = new Date().toISOString();
    const item = { id: crypto.randomUUID(), ...value, createdAt: now, updatedAt: now };
    announcements = [item, ...announcements];
    saveAnnouncements(announcements);
    return sendJson(res, 201, item);
  }

  if (m && req.method === 'PUT') {
    const idx = announcements.findIndex((a) => a.id === m[1]);
    if (idx < 0) return sendJson(res, 404, { error: 'お知らせが見つかりません。' });
    const { errors, value } = validateAnnouncement(await readJsonBody(req));
    if (errors.length) return sendJson(res, 400, { error: errors.join('\n') });
    const item = { ...announcements[idx], ...value, updatedAt: new Date().toISOString() };
    announcements = announcements.map((a, i) => (i === idx ? item : a));
    saveAnnouncements(announcements);
    return sendJson(res, 200, item);
  }

  if (m && req.method === 'DELETE') {
    const before = announcements.length;
    announcements = announcements.filter((a) => a.id !== m[1]);
    if (announcements.length === before) return sendJson(res, 404, { error: 'お知らせが見つかりません。' });
    saveAnnouncements(announcements);
    return sendJson(res, 200, { ok: true });
  }

  return sendJson(res, 404, { error: 'Not Found' });
}

const server = http.createServer(async (req, res) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Content-Security-Policy', "default-src 'self'; img-src 'self' data:; style-src 'self'; script-src 'self'");

  const url = new URL(req.url, 'http://localhost');
  try {
    if (url.pathname.startsWith('/api/')) {
      await handleApi(req, res, url.pathname, url.searchParams);
    } else if (req.method === 'GET' || req.method === 'HEAD') {
      serveStatic(req, res, decodeURIComponent(url.pathname));
    } else {
      res.writeHead(405);
      res.end();
    }
  } catch (err) {
    console.error(err);
    if (!res.headersSent) sendJson(res, err.status || 500, { error: err.status ? err.message : 'サーバーエラーが発生しました。' });
  }
});

server.listen(PORT, () => {
  console.log(`データ保存先: ${DATA_FILE}`);
  console.log(`${CONFIG.siteName}を起動しました: http://localhost:${PORT}`);
});
