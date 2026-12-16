'use strict';

/**
 * デモ版用の疑似 API（server.js の代わり）
 * データはこのブラウザの localStorage にだけ保存され、外部へは送信されません。
 */
(() => {
  const DATA_KEY = 'portal_demo_announcements';
  const LOGIN_KEY = 'portal_demo_login';
  const DEMO_PASSWORD = 'demo';
  const DEMO_STAFF_PASSWORD = 'staff';
  const PRIORITIES = ['通常', '重要', '緊急'];
  const config = window.PORTAL_DEMO_CONFIG;

  function load() {
    const raw = localStorage.getItem(DATA_KEY);
    if (raw) return JSON.parse(raw);
    save(window.PORTAL_DEMO_SAMPLE);
    return window.PORTAL_DEMO_SAMPLE;
  }
  function save(list) { localStorage.setItem(DATA_KEY, JSON.stringify(list)); }

  const today = () => new Date().toISOString().slice(0, 10);
  const isActive = (a) => !a.expiresAt || a.expiresAt >= today();
  const role = () => sessionStorage.getItem(LOGIN_KEY); // 'admin' | 'staff' | null
  const isAdmin = () => role() === 'admin';
  const canView = () => Boolean(role());
  const fail = (status, msg) => { throw Object.assign(new Error(msg), { status }); };

  function validate(b) {
    const v = {
      title: String(b.title || '').trim(), body: String(b.body || '').trim(), category: String(b.category || ''),
      priority: String(b.priority || '通常'), department: String(b.department || '').trim(),
      pinned: Boolean(b.pinned), expiresAt: b.expiresAt ? String(b.expiresAt) : '',
    };
    const errors = [];
    if (!v.title) errors.push('タイトルを入力してください。');
    if (!v.body) errors.push('本文を入力してください。');
    if (!config.categories.includes(v.category)) errors.push('カテゴリが不正です。');
    if (!PRIORITIES.includes(v.priority)) errors.push('重要度が不正です。');
    if (errors.length) fail(400, errors.join('\n'));
    return v;
  }

  window.PORTAL_DEMO_API = async (url, options = {}) => {
    const method = options.method || 'GET';
    const [path, qs] = url.split('?');
    const m = path.match(/^\/api\/announcements\/(.+)$/);
    let list = load();

    if (path === '/api/meta') {
      return { ...config, priorities: PRIORITIES, isAdmin: isAdmin(), loggedIn: canView(), staffLoginRequired: true, canView: canView() };
    }
    if (path === '/api/login') {
      if ((options.body || {}).password !== DEMO_PASSWORD) fail(401, 'パスワードが違います。（デモ版の管理者パスワードは demo です）');
      sessionStorage.setItem(LOGIN_KEY, 'admin');
      return { ok: true };
    }
    if (path === '/api/staff-login') {
      if ((options.body || {}).password !== DEMO_STAFF_PASSWORD) fail(401, 'パスワードが違います。（デモ版の職員パスワードは staff です）');
      sessionStorage.setItem(LOGIN_KEY, 'staff');
      return { ok: true };
    }
    if (path === '/api/logout') { sessionStorage.removeItem(LOGIN_KEY); return { ok: true }; }
    if (!canView()) fail(401, 'ログインしてください。');

    if (method === 'GET' && path === '/api/announcements') {
      const all = isAdmin() && qs === 'all=1';
      return list.filter((a) => all || isActive(a));
    }
    if (method === 'GET' && m) {
      const a = list.find((x) => x.id === decodeURIComponent(m[1]));
      if (!a || (!isAdmin() && !isActive(a))) fail(404, 'お知らせが見つかりません。');
      return a;
    }

    if (!isAdmin()) fail(401, '管理者としてログインしてください。');
    const now = new Date().toISOString();

    if (method === 'POST' && path === '/api/announcements') {
      const id = (crypto.randomUUID && crypto.randomUUID()) || String(Date.now());
      const item = { id, ...validate(options.body || {}), createdAt: now, updatedAt: now };
      save([item, ...list]);
      return item;
    }
    if (method === 'PUT' && m) {
      const old = list.find((x) => x.id === m[1]) || fail(404, 'お知らせが見つかりません。');
      const item = { ...old, ...validate(options.body || {}), updatedAt: now };
      save(list.map((x) => (x.id === item.id ? item : x)));
      return item;
    }
    if (method === 'DELETE' && m) {
      save(list.filter((x) => x.id !== m[1]));
      return { ok: true };
    }
    fail(404, 'Not Found');
  };

  // デモ表示の帯とリセットボタン
  window.addEventListener('DOMContentLoaded', () => {
    const bar = document.createElement('div');
    bar.className = 'demo-bar';
    bar.append('デモ版：データはこのブラウザ内だけに保存されます（職員パスワード：staff ／ 管理者パスワード：demo）　');
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'link-btn';
    btn.textContent = 'サンプルデータに戻す';
    btn.addEventListener('click', () => {
      if (!confirm('入力した内容を消して、サンプルデータに戻します。よろしいですか？')) return;
      localStorage.removeItem(DATA_KEY);
      localStorage.removeItem('portal_read_v1');
      location.hash = '#/';
      location.reload();
    });
    bar.append(btn);
    document.body.prepend(bar);
  });
})();
