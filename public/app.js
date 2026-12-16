'use strict';

(() => {
  const app = document.getElementById('app');
  const READ_KEY = 'portal_read_v1';
  const NEW_DAYS = 3;
  const PRIORITY_ORDER = { '緊急': 0, '重要': 1, '通常': 2 };

  const state = {
    meta: { categories: [], priorities: [], isAdmin: false },
    filter: { q: '', category: '', unreadOnly: false, sort: 'new' },
  };

  // ---------- ユーティリティ ----------

  /** 安全に DOM を組み立てる（文字列は textContent として扱う） */
  function h(tag, attrs, ...children) {
    const el = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs || {})) {
      if (v == null || v === false) continue;
      if (k === 'class') el.className = v;
      else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
      else if (k === 'value' || (k in el && typeof v !== 'string')) el[k] = v;
      else el.setAttribute(k, v === true ? '' : v);
    }
    for (const c of children.flat()) {
      if (c == null || c === false) continue;
      el.append(c instanceof Node ? c : String(c));
    }
    return el;
  }

  async function api(path, options = {}) {
    // デモ版（demo/index.html）ではサーバーの代わりにブラウザ内の疑似 API を使う
    if (window.PORTAL_DEMO_API) return window.PORTAL_DEMO_API(path, options);
    const res = await fetch(path, {
      credentials: 'same-origin',
      headers: options.body ? { 'Content-Type': 'application/json' } : {},
      ...options,
      body: options.body ? JSON.stringify(options.body) : undefined,
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw Object.assign(new Error(data.error || '通信エラーが発生しました。'), { status: res.status });
    return data;
  }

  function fmtDate(iso, withTime) {
    const d = new Date(iso);
    const pad = (n) => String(n).padStart(2, '0');
    const s = `${d.getFullYear()}/${pad(d.getMonth() + 1)}/${pad(d.getDate())}`;
    return withTime ? `${s} ${pad(d.getHours())}:${pad(d.getMinutes())}` : s;
  }

  function todayStr() {
    const d = new Date();
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  }

  const isExpired = (a) => Boolean(a.expiresAt) && a.expiresAt < todayStr();
  const isNew = (a) => Date.now() - new Date(a.createdAt).getTime() < NEW_DAYS * 86400000;

  // 既読管理（ブラウザごとに保存。内容が更新されたら再び未読扱い）
  function getReadMap() {
    try { return JSON.parse(localStorage.getItem(READ_KEY)) || {}; } catch { return {}; }
  }
  function isRead(a) { return getReadMap()[a.id] === a.updatedAt; }
  function markRead(list) {
    const map = getReadMap();
    list.forEach((a) => { map[a.id] = a.updatedAt; });
    localStorage.setItem(READ_KEY, JSON.stringify(map));
  }

  /** 本文中の URL をリンクにする */
  function linkify(text) {
    const frag = document.createDocumentFragment();
    const re = /https?:\/\/[^\s<>"'）」]+/g;
    let last = 0;
    let m;
    while ((m = re.exec(text))) {
      frag.append(text.slice(last, m.index));
      frag.append(h('a', { href: m[0], target: '_blank', rel: 'noopener noreferrer' }, m[0]));
      last = m.index + m[0].length;
    }
    frag.append(text.slice(last));
    return frag;
  }

  function badges(a, { showNew = true } = {}) {
    return [
      a.priority !== '通常' && h('span', { class: `badge badge-${a.priority}` }, a.priority),
      a.pinned && h('span', { class: 'badge badge-pin' }, '固定'),
      h('span', { class: 'badge badge-cat' }, a.category),
      showNew && isNew(a) && h('span', { class: 'badge badge-new' }, 'NEW'),
      isExpired(a) && h('span', { class: 'badge badge-expired' }, '掲載終了'),
    ];
  }

  function render(...nodes) {
    app.replaceChildren(...nodes);
    window.scrollTo(0, 0);
  }

  function setActiveNav(hash) {
    document.querySelectorAll('.header-nav a').forEach((a) => {
      a.classList.toggle('active', a.getAttribute('href') === hash);
    });
  }

  function showError(err) {
    render(h('div', { class: 'card empty' }, err.message || 'エラーが発生しました。', h('br'), h('a', { href: '#/' }, 'お知らせ一覧へ戻る')));
  }

  // ---------- 一覧画面 ----------

  function sortList(list, sort) {
    return [...list].sort((a, b) => {
      if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
      if (sort === 'priority' && a.priority !== b.priority) return PRIORITY_ORDER[a.priority] - PRIORITY_ORDER[b.priority];
      return b.createdAt.localeCompare(a.createdAt);
    });
  }

  async function viewList() {
    setActiveNav('#/');
    const all = await api('/api/announcements');
    const f = state.filter;

    const listEl = h('ul', { class: 'list' });
    const countEl = h('span', { class: 'muted' });
    const markAllBtn = h('button', { class: 'link-btn', type: 'button' }, 'すべて既読にする');

    const urgent = all.filter((a) => a.priority === '緊急' && !isRead(a));
    const alertEl = urgent.length
      ? h('div', { class: 'alert', role: 'alert' },
          h('strong', {}, `未読の緊急のお知らせが ${urgent.length} 件あります：`), ' ',
          ...urgent.map((a, i) => [i ? '／' : '', h('a', { href: `#/post/${a.id}` }, a.title)]))
      : null;

    function refresh() {
      const q = f.q.trim().toLowerCase();
      const filtered = sortList(all.filter((a) =>
        (!f.category || a.category === f.category) &&
        (!f.unreadOnly || !isRead(a)) &&
        (!q || `${a.title}\n${a.body}\n${a.department}`.toLowerCase().includes(q))
      ), f.sort);

      const unread = all.filter((a) => !isRead(a)).length;
      countEl.textContent = `${filtered.length} 件表示（未読 ${unread} 件）`;
      markAllBtn.classList.toggle('hidden', unread === 0);

      listEl.replaceChildren(...(filtered.length
        ? filtered.map((a) => h('li', { class: `list-item prio-${a.priority} ${isRead(a) ? '' : 'unread'}` },
            h('a', { href: `#/post/${a.id}` },
              h('div', { class: 'item-date' }, fmtDate(a.createdAt)),
              h('div', { class: 'item-main' },
                h('div', { class: 'item-badges' }, badges(a)),
                h('div', { class: 'item-title' }, a.title),
                a.department && h('div', { class: 'item-dept' }, a.department)))))
        : [h('li', { class: 'empty' }, '該当するお知らせはありません。')]));
    }

    markAllBtn.addEventListener('click', () => { markRead(all); viewList(); });

    const chips = h('div', { class: 'chips', role: 'group', 'aria-label': 'カテゴリで絞り込み' },
      ['', ...state.meta.categories].map((c) => h('button', {
        class: 'chip', type: 'button', 'aria-pressed': String(f.category === c),
        onclick: (e) => {
          f.category = c;
          chips.querySelectorAll('.chip').forEach((el) => el.setAttribute('aria-pressed', 'false'));
          e.currentTarget.setAttribute('aria-pressed', 'true');
          refresh();
        },
      }, c || 'すべて')));

    const toolbar = h('div', { class: 'toolbar' },
      h('input', { type: 'search', placeholder: 'キーワードで検索（タイトル・本文・部署）', value: f.q, 'aria-label': 'キーワード検索',
        oninput: (e) => { f.q = e.target.value; refresh(); } }),
      h('select', { 'aria-label': '並び順', onchange: (e) => { f.sort = e.target.value; refresh(); } },
        h('option', { value: 'new', selected: f.sort === 'new' }, '新しい順'),
        h('option', { value: 'priority', selected: f.sort === 'priority' }, '重要度順')),
      h('label', { class: 'btn' },
        h('input', { type: 'checkbox', checked: f.unreadOnly, onchange: (e) => { f.unreadOnly = e.target.checked; refresh(); } }),
        '未読のみ'));

    render(
      h('h1', { class: 'page-title' }, 'お知らせ'),
      alertEl,
      toolbar,
      chips,
      h('div', { class: 'summary' }, countEl, markAllBtn),
      h('div', { class: 'card' }, listEl),
    );
    refresh();
  }

  // ---------- 詳細画面 ----------

  async function viewPost(id) {
    setActiveNav('');
    const a = await api(`/api/announcements/${encodeURIComponent(id)}`);
    markRead([a]);
    const updated = a.updatedAt !== a.createdAt;
    render(
      h('a', { href: '#/', class: 'back-link' }, '← お知らせ一覧へ戻る'),
      h('article', { class: 'card detail' },
        h('div', { class: 'item-badges' }, badges(a)),
        h('h1', {}, a.title),
        h('div', { class: 'detail-meta' },
          h('span', {}, `掲載日：${fmtDate(a.createdAt, true)}`),
          updated && h('span', {}, `更新日：${fmtDate(a.updatedAt, true)}`),
          a.department && h('span', {}, `発信：${a.department}`),
          a.expiresAt && h('span', {}, `掲載期限：${a.expiresAt.replace(/-/g, '/')}`)),
        h('div', { class: 'detail-body' }, linkify(a.body))),
      h('div', { class: 'form-actions no-print mt' },
        h('button', { class: 'btn', type: 'button', onclick: () => window.print() }, '印刷'),
        state.meta.isAdmin && h('a', { class: 'btn', href: `#/edit/${a.id}` }, '編集')),
    );
  }

  // ---------- 管理画面 ----------

  /** ログイン画面。kind = 'staff'（職員共通パスワード）または 'admin'（管理者） */
  function viewLogin(kind = 'admin') {
    const staff = kind === 'staff';
    setActiveNav(staff ? '' : '#/admin');
    const err = h('div', { class: 'error', role: 'alert' });
    const pw = h('input', { type: 'password', id: 'pw', autocomplete: 'current-password', required: true });
    const form = h('form', { class: 'card form login', onsubmit: async (e) => {
      e.preventDefault();
      err.textContent = '';
      try {
        await api(staff ? '/api/staff-login' : '/api/login', { method: 'POST', body: { password: pw.value } });
        await loadMeta();
        route();
      } catch (ex) { err.textContent = ex.message; pw.select(); }
    } },
      h('h1', { class: 'page-title' }, staff ? '職員ログイン' : '管理者ログイン'),
      staff && h('p', { class: 'muted m0 note' }, 'お知らせを見るには、職員共通のパスワードを入力してください。パスワードが分からない場合は所属長にお問い合わせください。'),
      h('div', { class: 'form-row' }, h('label', { for: 'pw' }, staff ? '職員共通パスワード' : '管理者パスワード'), pw),
      err,
      h('button', { class: 'btn btn-primary', type: 'submit' }, 'ログイン'),
      staff
        ? h('a', { href: '#/admin', class: 'note' }, 'お知らせを投稿する管理者の方はこちら')
        : state.meta.staffLoginRequired && !state.meta.canView && h('a', { href: '#/', class: 'note' }, '職員ログインに戻る'));
    render(form);
    pw.focus();
  }

  async function logout() {
    await api('/api/logout', { method: 'POST' });
    await loadMeta();
    if (location.hash === '#/' || location.hash === '') route();
    else location.hash = '#/';
  }

  async function viewAdmin() {
    setActiveNav('#/admin');
    if (!state.meta.isAdmin) return viewLogin('admin');
    const list = sortList(await api('/api/announcements?all=1'), 'new');

    const rows = list.map((a) => h('tr', { class: isExpired(a) ? 'expired' : '' },
      h('td', {}, fmtDate(a.createdAt)),
      h('td', {}, h('div', { class: 'item-badges' }, badges(a, { showNew: false })), h('a', { href: `#/post/${a.id}` }, a.title)),
      h('td', {}, a.department || '—'),
      h('td', {}, a.expiresAt ? a.expiresAt.replace(/-/g, '/') : 'なし'),
      h('td', { class: 'actions' },
        h('a', { class: 'btn btn-sm', href: `#/edit/${a.id}` }, '編集'), ' ',
        h('button', { class: 'btn btn-sm btn-danger', type: 'button', onclick: async () => {
          if (!confirm(`「${a.title}」を削除します。よろしいですか？\nこの操作は取り消せません。`)) return;
          try { await api(`/api/announcements/${a.id}`, { method: 'DELETE' }); viewAdmin(); } catch (ex) { alert(ex.message); }
        } }, '削除'))));

    render(
      h('div', { class: 'admin-head' },
        h('h1', { class: 'page-title m0' }, 'お知らせ管理'),
        h('div', { class: 'form-actions' },
          h('a', { class: 'btn btn-primary', href: '#/new' }, '＋ 新規作成'),
          h('button', { class: 'btn', type: 'button', onclick: logout }, 'ログアウト'))),
      h('div', { class: 'card table-wrap' },
        h('table', {},
          h('thead', {}, h('tr', {}, h('th', {}, '掲載日'), h('th', {}, 'タイトル'), h('th', {}, '発信部署'), h('th', {}, '掲載期限'), h('th', {}, ''))),
          h('tbody', {}, rows.length ? rows : h('tr', {}, h('td', { colspan: '5', class: 'empty' }, 'お知らせはまだありません。'))))),
    );
  }

  async function viewEdit(id) {
    setActiveNav('#/admin');
    if (!state.meta.isAdmin) return viewLogin('admin');
    const a = id ? await api(`/api/announcements/${encodeURIComponent(id)}`) : {
      title: '', body: '', category: state.meta.categories[0], priority: '通常', department: '', pinned: false, expiresAt: '',
    };

    const field = (name, label, input, required) => h('div', { class: 'form-row' },
      h('label', { for: `f-${name}` }, label, required && h('span', { class: 'required' }, '必須')), input);
    const select = (name, options, value) => h('select', { id: `f-${name}`, name },
      options.map((o) => h('option', { value: o, selected: o === value }, o)));

    const err = h('div', { class: 'error', role: 'alert' });
    const form = h('form', { class: 'card form', onsubmit: async (e) => {
      e.preventDefault();
      const fd = new FormData(form);
      const body = {
        title: fd.get('title'), body: fd.get('body'), category: fd.get('category'), priority: fd.get('priority'),
        department: fd.get('department'), expiresAt: fd.get('expiresAt'), pinned: fd.get('pinned') === 'on',
      };
      try {
        const saved = id
          ? await api(`/api/announcements/${id}`, { method: 'PUT', body })
          : await api('/api/announcements', { method: 'POST', body });
        location.hash = `#/post/${saved.id}`;
      } catch (ex) { err.textContent = ex.message; }
    } },
      field('title', 'タイトル', h('input', { type: 'text', id: 'f-title', name: 'title', value: a.title, maxlength: '120', required: true }), true),
      h('div', { class: 'form-grid' },
        field('category', 'カテゴリ', select('category', state.meta.categories, a.category)),
        field('priority', '重要度', select('priority', state.meta.priorities, a.priority)),
        field('department', '発信部署', h('input', { type: 'text', id: 'f-department', name: 'department', value: a.department, maxlength: '60', placeholder: '例：総務課' })),
        field('expiresAt', '掲載期限（任意）', h('input', { type: 'date', id: 'f-expiresAt', name: 'expiresAt', value: a.expiresAt }))),
      field('body', '本文', h('textarea', { id: 'f-body', name: 'body', required: true, value: a.body }), true),
      h('label', { class: 'checkbox' }, h('input', { type: 'checkbox', name: 'pinned', checked: a.pinned }), '一覧の先頭に固定表示する'),
      h('p', { class: 'muted m0 note' }, '本文中の URL は自動でリンクになります。掲載期限を過ぎると職員向け一覧には表示されなくなります。'),
      err,
      h('div', { class: 'form-actions' },
        h('a', { class: 'btn', href: id ? `#/post/${id}` : '#/admin' }, 'キャンセル'),
        h('button', { class: 'btn btn-primary', type: 'submit' }, id ? '更新する' : '掲載する')));

    render(h('h1', { class: 'page-title' }, id ? 'お知らせを編集' : 'お知らせを新規作成'), form);
    form.querySelector('#f-title').focus();
  }

  // ---------- ルーティング ----------

  async function route() {
    const hash = location.hash || '#/';
    let m;
    try {
      // 職員ログインが必要な設定で未ログインなら、管理者ログイン以外は職員ログイン画面へ
      if (!state.meta.canView && hash !== '#/admin') return viewLogin('staff');
      if ((m = hash.match(/^#\/post\/(.+)$/))) await viewPost(m[1]);
      else if ((m = hash.match(/^#\/edit\/(.+)$/))) await viewEdit(m[1]);
      else if (hash === '#/new') await viewEdit(null);
      else if (hash === '#/admin') await viewAdmin();
      else await viewList();
    } catch (err) {
      if (err.status === 401) {
        // セッション切れなど：最新のログイン状態を取り直して適切なログイン画面を出す
        await loadMeta().catch(() => {});
        viewLogin(state.meta.canView ? 'admin' : 'staff');
      } else showError(err);
    }
  }

  /** サイト設定とログイン状態を取得してヘッダー等に反映する */
  async function loadMeta() {
    const meta = await api('/api/meta');
    state.meta = meta;
    document.title = meta.siteName;
    document.getElementById('site-name').textContent = meta.siteName;
    document.getElementById('site-footer').textContent = meta.footerText;
    document.getElementById('nav-logout').classList.toggle('hidden', !meta.loggedIn);
    document.getElementById('nav-list').classList.toggle('hidden', !meta.canView);
  }

  document.getElementById('nav-logout').addEventListener('click', logout);
  window.addEventListener('hashchange', route);
  loadMeta().then(route).catch(showError);
})();
