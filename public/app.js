// Avito Hub — фронтенд без сборки. Весь пользовательский текст выводится через textContent.

// ---------------- helpers ----------------
function h(tag, attrs, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v === undefined || v === null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k === 'style' && typeof v === 'object') Object.assign(el.style, v);
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k === 'value') el.value = v;
    else if (k === 'checked') el.checked = v;
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const c of children.flat(Infinity)) {
    if (c === null || c === undefined || c === false) continue;
    el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
  return el;
}
const $ = (sel, root = document) => root.querySelector(sel);
// replaceChildren без строк "false"/"null" для условных элементов
const nativeReplace = Element.prototype.replaceChildren;
Element.prototype.replaceChildren = function (...kids) {
  return nativeReplace.apply(this, kids.flat(Infinity).filter((k) => k !== null && k !== undefined && k !== false));
};

async function api(method, url, body, { form } = {}) {
  const opts = { method, headers: {} };
  if (form) opts.body = form;
  else if (body !== undefined) { opts.headers['Content-Type'] = 'application/json'; opts.body = JSON.stringify(body); }
  const res = await fetch(url, opts);
  const data = await res.json().catch(() => ({}));
  if (res.status === 401 && url !== '/api/login') { state.authed = false; render(); throw new Error('Требуется вход'); }
  if (!res.ok) throw new Error(data.error || `Ошибка ${res.status}`);
  return data;
}

function toast(text, { title, error, onclick, timeout = 5000 } = {}) {
  const t = h('div', { class: 'toast' + (error ? ' err' : ''), onclick: () => { onclick?.(); t.remove(); } }, title && h('div', { class: 'tt' }, title), text);
  $('#toasts').append(t);
  setTimeout(() => t.remove(), timeout);
}
const fail = (e) => toast(e.message, { error: true, timeout: 8000 });

async function busy(btn, fn) {
  const old = btn.textContent;
  btn.disabled = true; btn.textContent = '…';
  try { return await fn(); } catch (e) { fail(e); } finally { btn.disabled = false; btn.textContent = old; }
}

const pad = (n) => String(n).padStart(2, '0');
function fmtTime(sec) {
  if (!sec) return '';
  const d = new Date(sec * 1000), now = new Date();
  if (d.toDateString() === now.toDateString()) return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  const y = new Date(now); y.setDate(now.getDate() - 1);
  if (d.toDateString() === y.toDateString()) return 'вчера';
  return d.toLocaleDateString('ru-RU', { day: 'numeric', month: 'short', ...(d.getFullYear() !== now.getFullYear() ? { year: 'numeric' } : {}) });
}
const fmtDay = (sec) => new Date(sec * 1000).toLocaleDateString('ru-RU', { day: 'numeric', month: 'long', year: 'numeric' });
const fmtPrice = (p) => (p === null || p === undefined || p === '' ? '—' : Number(p).toLocaleString('ru-RU') + ' ₽');
const COLORS = ['#0a84ff', '#2fa85a', '#e5484d', '#f59e0b', '#a855f7', '#14b8a6', '#ec4899', '#64748b'];
const STATUS = { active: 'Активно', old: 'Архив', blocked: 'Заблокировано', rejected: 'Отклонено', removed: 'Удалено' };

// ---------------- state ----------------
const state = {
  authed: true, passwordRequired: false, publicUrl: '',
  cabinets: [], current: localStorage.getItem('hub.current') || 'all', tab: 'chats',
  chats: [], chatFilter: { q: '', unread: false }, active: null, messages: [], templates: [],
  showSide: false,
};
const cab = (id) => state.cabinets.find((c) => String(c.id) === String(id));
const curCab = () => (state.current === 'all' ? null : cab(state.current));

// ---------------- boot ----------------
async function boot() {
  const me = await api('GET', '/api/me');
  Object.assign(state, { authed: me.authed, passwordRequired: me.passwordRequired, publicUrl: me.publicUrl });
  if (!state.authed) return render();
  await loadCabinets();
  if (state.current !== 'all' && !cab(state.current)) state.current = 'all';
  await Promise.all([loadChats(), loadTemplates()]);
  render();
  connectEvents();
  if ('Notification' in window && Notification.permission === 'default') {
    document.addEventListener('click', () => Notification.requestPermission(), { once: true });
  }
}

async function loadCabinets() { state.cabinets = await api('GET', '/api/cabinets'); updateTitle(); }
async function loadChats() {
  const p = new URLSearchParams({ cabinet: state.current, q: state.chatFilter.q, unread: state.chatFilter.unread ? '1' : '' });
  state.chats = await api('GET', '/api/chats?' + p);
}
async function loadTemplates() { state.templates = await api('GET', '/api/templates?cabinet=' + state.current); }

function updateTitle() {
  const n = state.cabinets.reduce((s, c) => s + c.unread_chats, 0);
  document.title = (n ? `(${n}) ` : '') + 'Avito Hub';
}

// ---------------- realtime ----------------
let es;
function connectEvents() {
  es?.close();
  es = new EventSource('/api/events');
  es.addEventListener('message', (ev) => onMessageEvent(JSON.parse(ev.data)));
  es.addEventListener('chat', (ev) => { upsertChatLocal(JSON.parse(ev.data)); refreshCabinetsSoon(); });
  es.addEventListener('cabinets', () => refreshCabinetsSoon());
  es.addEventListener('cabinet-error', () => refreshCabinetsSoon());
}

let cabTimer;
function refreshCabinetsSoon() {
  clearTimeout(cabTimer);
  cabTimer = setTimeout(async () => { await loadCabinets(); renderSide(); if (state.tab === 'ads') renderTopbar(); }, 300);
}

function upsertChatLocal(chat) {
  if (!chat) return;
  const matches = state.current === 'all' || String(chat.cabinet_id) === String(state.current);
  const i = state.chats.findIndex((c) => c.cabinet_id === chat.cabinet_id && c.id === chat.id);
  if (i >= 0) state.chats.splice(i, 1);
  if (matches && (!state.chatFilter.unread || chat.unread > 0)) {
    state.chats.push(chat);
    state.chats.sort((a, b) => (b.last_message_at || 0) - (a.last_message_at || 0));
  }
  if (state.tab === 'chats') renderChatList();
}

function onMessageEvent({ message, chat }) {
  const isActive = state.active && chat && state.active.cabinet_id === chat.cabinet_id && state.active.id === chat.id;
  if (isActive) {
    if (!state.messages.some((m) => m.id === message.id)) { state.messages.push(message); renderMessages(true); }
    if (message.direction === 'in' && document.visibilityState === 'visible') markRead(chat);
  }
  upsertChatLocal(chat);
  refreshCabinetsSoon();
  if (message.direction === 'in') {
    const title = `${chat?.cabinet_name || ''}: ${chat?.user_name || 'Покупатель'}`;
    const text = message.text || '📷 Фото';
    beep();
    if (!isActive || document.visibilityState !== 'visible') {
      toast(text, { title, onclick: () => openChat(chat) });
      if ('Notification' in window && Notification.permission === 'granted' && document.visibilityState !== 'visible') {
        const n = new Notification(title, { body: text, tag: chat.id });
        n.onclick = () => { window.focus(); openChat(chat); n.close(); };
      }
    }
  }
}

let audioCtx;
function beep() {
  try {
    audioCtx ||= new AudioContext();
    const o = audioCtx.createOscillator(), g = audioCtx.createGain();
    o.frequency.value = 880; g.gain.setValueAtTime(0.08, audioCtx.currentTime);
    g.gain.exponentialRampToValueAtTime(0.0001, audioCtx.currentTime + 0.25);
    o.connect(g).connect(audioCtx.destination); o.start(); o.stop(audioCtx.currentTime + 0.25);
  } catch {}
}

// ---------------- render ----------------
function render() {
  const app = $('#app');
  app.replaceChildren();
  if (!state.authed) return app.append(renderLogin());
  app.append(h('div', { class: 'layout' + (state.showSide ? ' show-side' : ''), id: 'layout' },
    h('aside', { class: 'side', id: 'side' }),
    h('main', { class: 'main' }, h('div', { class: 'topbar', id: 'topbar' }), h('div', { class: 'content', id: 'content' }))));
  renderSide(); renderTopbar(); renderContent();
}

function renderLogin() {
  const inp = h('input', { type: 'password', placeholder: 'Пароль', autofocus: true });
  const go = async (e) => {
    e.preventDefault();
    try { await api('POST', '/api/login', { password: inp.value }); boot(); } catch (err) { fail(err); }
  };
  return h('div', { class: 'login' }, h('form', { class: 'card', onsubmit: go },
    h('h2', {}, 'Avito Hub'), h('label', { class: 'field' }, inp), h('button', { class: 'btn primary', style: { width: '100%' } }, 'Войти')));
}

function renderSide() {
  const side = $('#side'); if (!side) return;
  const total = state.cabinets.reduce((s, c) => s + c.unread_chats, 0);
  const item = (id, name, color, unread, extra) => h('div', {
    class: 'cab' + (String(state.current) === String(id) ? ' active' : ''),
    onclick: () => switchCabinet(id),
  }, h('span', { class: 'dot', style: { background: color } }), h('span', { class: 'name' }, name), extra, unread ? h('span', { class: 'badge' }, unread) : null);
  side.replaceChildren(
    h('div', { class: 'brand' }, '💬 Avito Hub'),
    h('div', { class: 'cabs' },
      item('all', 'Все кабинеты', 'conic-gradient(#0a84ff 0 25%, #2fa85a 0 50%, #e5484d 0 75%, #a855f7 0)', total),
      h('div', { class: 'sep' }),
      state.cabinets.map((c) => item(c.id, c.name, c.color, c.unread_chats,
        !c.connected ? h('span', { class: 'warn', title: 'Не подключён к Авито' }, '●') : c.last_error ? h('span', { class: 'warn', title: c.last_error }, '⚠') : null)),
      !state.cabinets.length && h('div', { class: 'empty', style: { color: '#9aa0b4' } }, 'Кабинетов пока нет')),
    h('div', { class: 'bottom' },
      h('button', { class: 'btn', onclick: () => cabinetModal() }, '+ Кабинет'),
      state.passwordRequired && h('button', { class: 'btn', style: { flex: 'none' }, title: 'Выйти', onclick: async () => { await api('POST', '/api/logout'); location.reload(); } }, '⎋')));
  updateTitle();
}

async function switchCabinet(id) {
  state.current = String(id);
  localStorage.setItem('hub.current', state.current);
  state.active = null; state.messages = []; state.showSide = false;
  if (id === 'all' && state.tab !== 'chats') state.tab = 'chats';
  $('#layout')?.classList.remove('show-side');
  await Promise.all([loadChats(), loadTemplates()]).catch(fail);
  renderSide(); renderTopbar(); renderContent();
}

function renderTopbar() {
  const top = $('#topbar'); if (!top) return;
  const c = curCab();
  const tab = (id, label) => h('button', { class: 'tab' + (state.tab === id ? ' active' : ''), onclick: () => { state.tab = id; renderTopbar(); renderContent(); } }, label);
  top.replaceChildren(
    h('button', { class: 'icon-btn mobile-only', onclick: () => { state.showSide = !state.showSide; $('#layout').classList.toggle('show-side'); } }, '☰'),
    h('h1', {}, c ? h('span', { class: 'dot', style: { background: c.color, width: '12px', height: '12px', borderRadius: '50%', display: 'inline-block' } }) : null, c ? c.name : 'Все кабинеты'),
    h('div', { class: 'tabs' }, tab('chats', 'Сообщения'), c && tab('ads', 'Объявления' + (c.feed_dirty ? ' •' : '')), c && tab('settings', 'Настройки')),
    h('div', { class: 'spacer' }),
    state.tab === 'chats' && h('button', { class: 'btn small', title: 'Синхронизировать с Авито', onclick: (e) => busy(e.currentTarget, async () => {
      const r = await api('POST', '/api/sync', { cabinet: state.current });
      await Promise.all([loadChats(), loadCabinets()]); renderChatList(); renderSide();
      const errs = Object.entries(r.errors || {});
      if (errs.length) errs.forEach(([id, msg]) => toast(msg, { title: cab(id)?.name, error: true })); else toast('Чаты обновлены');
    }) }, '⟳ Обновить'));
}

function renderContent() {
  const content = $('#content'); if (!content) return;
  content.replaceChildren();
  if (!state.cabinets.length) {
    return content.append(h('div', { class: 'page' }, h('div', { class: 'card' },
      h('h2', {}, 'Добро пожаловать!'),
      h('p', {}, 'Создайте кабинет для каждого направления и подключите к нему аккаунт Авито по API (client_id и client_secret из раздела «Для профессионалов → API» в личном кабинете Авито).'),
      h('button', { class: 'btn primary', onclick: () => cabinetModal() }, '+ Создать кабинет'))));
  }
  if (state.tab === 'chats') return renderChats(content);
  if (state.tab === 'ads') return renderAds(content);
  if (state.tab === 'settings') return renderSettings(content);
}

// ---------------- chats ----------------
function renderChats(content) {
  const q = h('input', { type: 'text', placeholder: 'Поиск по имени, объявлению, тексту', value: state.chatFilter.q });
  let t;
  q.addEventListener('input', () => { clearTimeout(t); t = setTimeout(async () => { state.chatFilter.q = q.value; await loadChats(); renderChatList(); }, 300); });
  const unreadBtn = h('button', { class: 'btn small' + (state.chatFilter.unread ? ' primary' : ''), title: 'Только непрочитанные', onclick: async () => {
    state.chatFilter.unread = !state.chatFilter.unread; unreadBtn.classList.toggle('primary'); await loadChats(); renderChatList();
  } }, 'Непрочит.');
  content.append(h('div', { class: 'chats' + (state.active ? ' open' : ''), id: 'chats' },
    h('div', { class: 'chatlist' }, h('div', { class: 'filters' }, q, unreadBtn), h('div', { class: 'items', id: 'chatitems' })),
    h('div', { class: 'dialog', id: 'dialog' })));
  renderChatList(); renderDialog();
}

function renderChatList() {
  const box = $('#chatitems'); if (!box) return;
  const showCab = state.current === 'all';
  box.replaceChildren(...state.chats.map((ch) => {
    const active = state.active && state.active.cabinet_id === ch.cabinet_id && state.active.id === ch.id;
    return h('div', { class: 'chatitem' + (active ? ' active' : '') + (ch.unread ? ' unread' : ''), onclick: () => openChat(ch) },
      h('div', { class: 'thumb', style: { backgroundImage: ch.item_image ? `url("${encodeURI(ch.item_image)}")` : (ch.user_avatar ? `url("${encodeURI(ch.user_avatar)}")` : '') } },
        showCab && h('span', { class: 'cabdot', style: { background: ch.cabinet_color }, title: ch.cabinet_name })),
      h('div', { class: 'body' },
        h('div', { class: 'l1' }, h('span', { class: 'who' }, ch.user_name || 'Покупатель'), h('span', { class: 'time' }, fmtTime(ch.last_message_at))),
        h('div', { class: 'item' }, showCab && h('span', { class: 'cabtag', style: { background: ch.cabinet_color, marginRight: '6px' } }, ch.cabinet_name), ch.item_title || ''),
        h('div', { class: 'l3' }, h('span', { class: 'last' }, (ch.last_message_dir === 'out' ? 'Вы: ' : '') + (ch.last_message_text || '')), ch.unread ? h('span', { class: 'badge' }, ch.unread) : null)));
  }));
  if (!state.chats.length) box.append(h('div', { class: 'empty' }, state.cabinets.some((c) => c.connected) ? 'Чатов нет' : 'Подключите кабинет к Авито в «Настройках», чтобы получать сообщения'));
}

async function openChat(ch) {
  if (state.current !== 'all' && String(ch.cabinet_id) !== String(state.current)) { state.current = 'all'; state.tab = 'chats'; await loadChats(); render(); }
  if (state.tab !== 'chats') { state.tab = 'chats'; renderTopbar(); renderContent(); }
  state.active = ch; state.messages = [];
  $('#chats')?.classList.add('open');
  renderChatList(); renderDialog(true);
  try {
    const r = await api('GET', `/api/chats/${ch.cabinet_id}/${encodeURIComponent(ch.id)}/messages`);
    if (state.active?.id !== ch.id) return;
    state.messages = r.messages;
    if (r.chat) state.active = r.chat;
    if (r.warning) toast(r.warning, { title: 'Не удалось обновить переписку', error: true });
    renderDialog();
    if (ch.unread) markRead(ch);
  } catch (e) { fail(e); }
}

async function markRead(ch) {
  try { await api('POST', `/api/chats/${ch.cabinet_id}/${encodeURIComponent(ch.id)}/read`); } catch {}
}

function renderDialog(loading) {
  const d = $('#dialog'); if (!d) return;
  const ch = state.active;
  if (!ch) return d.replaceChildren(h('div', { class: 'empty', style: { margin: 'auto' } }, 'Выберите чат слева'));
  const c = cab(ch.cabinet_id);
  const ta = h('textarea', { rows: 1, placeholder: 'Сообщение… (Enter — отправить, Shift+Enter — перенос)' });
  const autosize = () => { ta.style.height = 'auto'; ta.style.height = Math.min(ta.scrollHeight, 180) + 'px'; };
  ta.addEventListener('input', autosize);
  const send = async () => {
    const text = ta.value.trim(); if (!text) return;
    sendBtn.disabled = true;
    try {
      const m = await api('POST', `/api/chats/${ch.cabinet_id}/${encodeURIComponent(ch.id)}/messages`, { text });
      ta.value = ''; autosize();
      if (m && !state.messages.some((x) => x.id === m.id)) { state.messages.push(m); renderMessages(true); }
    } catch (e) { fail(e); } finally { sendBtn.disabled = false; ta.focus(); }
  };
  ta.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); send(); } });
  const sendBtn = h('button', { class: 'btn primary', onclick: send }, 'Отправить');
  const file = h('input', { type: 'file', accept: 'image/*', style: { display: 'none' }, onchange: async () => {
    if (!file.files[0]) return;
    const fd = new FormData(); fd.append('image', file.files[0]);
    try {
      const m = await api('POST', `/api/chats/${ch.cabinet_id}/${encodeURIComponent(ch.id)}/image`, null, { form: fd });
      if (m && !state.messages.some((x) => x.id === m.id)) { state.messages.push(m); renderMessages(true); }
    } catch (e) { fail(e); }
    file.value = '';
  } });

  d.replaceChildren(
    h('div', { class: 'head' },
      h('button', { class: 'icon-btn mobile-only', onclick: () => { state.active = null; $('#chats').classList.remove('open'); renderChatList(); } }, '←'),
      h('div', { class: 'thumb', style: { backgroundImage: ch.item_image ? `url("${encodeURI(ch.item_image)}")` : '' } }),
      h('div', { class: 'grow', style: { flex: 1, minWidth: 0 } },
        h('div', { class: 't1' }, ch.user_name || 'Покупатель', ' ', c && h('span', { class: 'cabtag', style: { background: c.color } }, c.name)),
        h('div', { class: 't2' }, ch.item_url ? h('a', { href: ch.item_url, target: '_blank', rel: 'noopener' }, ch.item_title || 'Объявление') : (ch.item_title || ''), ch.item_price ? ` · ${ch.item_price}` : ''))),
    h('div', { class: 'msgs', id: 'msgs' }, loading ? h('div', { class: 'empty' }, 'Загрузка…') : null),
    h('div', { class: 'composer' },
      state.templates.length ? h('div', { class: 'templates' }, state.templates.map((t) => h('span', { class: 'tpl', title: t.text, onclick: () => { ta.value = ta.value ? ta.value + '\n' + t.text : t.text; autosize(); ta.focus(); } }, t.text))) : null,
      h('div', { class: 'row' },
        h('button', { class: 'icon-btn', title: 'Отправить фото', onclick: () => file.click() }, '📎'), file,
        h('button', { class: 'icon-btn', title: 'Шаблоны ответов', onclick: () => templatesModal() }, '⚡'),
        h('div', { class: 'grow' }, ta), sendBtn)));
  if (!loading) renderMessages(true);
  ta.focus();
}

function renderMessages(scroll) {
  const box = $('#msgs'); if (!box) return;
  const nodes = [];
  let day = '';
  for (const m of state.messages) {
    const dd = fmtDay(m.created);
    if (dd !== day) { day = dd; nodes.push(h('div', { class: 'daysep' }, dd)); }
    const cls = m.type === 'system' ? 'system' : m.direction === 'out' ? 'out' : 'in';
    const t = new Date(m.created * 1000);
    nodes.push(h('div', { class: 'msg ' + cls },
      m.image_url && h('img', { src: m.image_url, loading: 'lazy', onclick: () => document.body.append(h('div', { class: 'lightbox', onclick: (e) => e.currentTarget.remove() }, h('img', { src: m.image_url }))) }),
      m.text && !(m.image_url && m.text === '📷 Фото') ? m.text : null,
      cls !== 'system' && h('div', { class: 'meta' }, `${pad(t.getHours())}:${pad(t.getMinutes())}`, cls === 'out' ? (m.is_read ? ' ✓✓' : ' ✓') : '')));
  }
  if (!state.messages.length) nodes.push(h('div', { class: 'empty' }, 'Сообщений пока нет'));
  const nearBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 120;
  box.replaceChildren(...nodes);
  if (scroll || nearBottom) box.scrollTop = box.scrollHeight;
}

function templatesModal() {
  const list = h('div');
  const draw = () => list.replaceChildren(...state.templates.map((t) => h('div', { class: 'row', style: { borderBottom: '1px solid #f1f2f4', padding: '8px 0' } },
    h('div', { class: 'grow', style: { whiteSpace: 'pre-wrap' } }, t.text),
    h('span', { class: 'hint' }, t.cabinet_id ? cab(t.cabinet_id)?.name || '' : 'все кабинеты'),
    h('button', { class: 'icon-btn', title: 'Удалить', onclick: async () => { await api('DELETE', '/api/templates/' + t.id); await loadTemplates(); draw(); renderDialog(); } }, '🗑'))),
    !state.templates.length ? h('div', { class: 'hint' }, 'Шаблонов пока нет') : null);
  const ta = h('textarea', { rows: 3, placeholder: 'Например: Здравствуйте! Да, актуально. Когда удобно посмотреть?' });
  const scope = h('select', {}, h('option', { value: '' }, 'Для всех кабинетов'), state.cabinets.map((c) => h('option', { value: c.id, selected: String(c.id) === state.current }, 'Только «' + c.name + '»')));
  draw();
  modal('Шаблоны быстрых ответов', h('div', {}, list, h('div', { style: { marginTop: '14px' } }, ta, h('div', { class: 'row', style: { marginTop: '8px' } }, h('div', { class: 'grow' }, scope),
    h('button', { class: 'btn primary', onclick: async () => {
      if (!ta.value.trim()) return;
      try { await api('POST', '/api/templates', { text: ta.value, cabinet_id: scope.value ? Number(scope.value) : null }); ta.value = ''; await loadTemplates(); draw(); renderDialog(); } catch (e) { fail(e); }
    } }, 'Добавить')))));
}

// ---------------- ads ----------------
async function renderAds(content) {
  const c = curCab();
  const page = h('div', { class: 'page' });
  content.append(page);
  if (!c.connected) page.append(h('div', { class: 'banner err' }, 'Кабинет не подключён к Авито. Откройте «Настройки» и нажмите «Проверить и подключить».'));
  if (c.feed_dirty) {
    page.append(h('div', { class: 'banner' }, h('div', { class: 'grow', style: { flex: 1 } }, 'Есть изменения, которые ещё не отправлены на Авито. Они уйдут при следующей плановой автозагрузке, или выгрузите сейчас.'),
      h('button', { class: 'btn primary', onclick: (e) => busy(e.currentTarget, async () => {
        const sum = await api('GET', `/api/cabinets/${c.id}/feed-summary`);
        if (sum.drafts.length && !confirm(`Уйдёт на Авито: ${sum.in_feed}.\nНе уйдут, пока не исправлены ошибки (черновики): ${sum.drafts.length}\n — ${sum.drafts.map((d) => d.title).join('\n — ')}\n\nВыгрузить остальные?`)) return;
        if (sum.published_with_errors.length && !confirm(`У ${sum.published_with_errors.length} уже опубликованных объявлений есть ошибки — Авито может отклонить изменения по ним:\n — ${sum.published_with_errors.map((d) => d.title).join('\n — ')}\n\nВсё равно выгрузить?`)) return;
        const r = await api('POST', `/api/cabinets/${c.id}/autoload/upload`);
        toast(`Выгрузка запущена: ${r.in_feed} объявл. Результат появится в «Отчёте автозагрузки» через несколько минут.`); await loadCabinets(); renderTopbar(); renderContent();
      }) }, 'Выгрузить на Авито')));
  }
  if (!state.publicUrl) page.append(h('div', { class: 'banner info' }, 'PUBLIC_URL не задан: Авито не сможет скачать фид и фото. Создавать и редактировать объявления можно, но публикация заработает после настройки публичного адреса.'));

  // Управляемые объявления
  const adsBox = h('div', {}, h('div', { class: 'hint' }, 'Загрузка…'));
  page.append(h('div', { class: 'card' },
    h('div', { class: 'row', style: { marginBottom: '10px' } },
      h('h2', { class: 'grow', style: { margin: 0 } }, 'Объявления сервиса', h('span', { class: 'sub' }, 'публикуются через Автозагрузку')),
      h('button', { class: 'btn small', onclick: () => reportModal(c) }, 'Отчёт автозагрузки'),
      h('button', { class: 'btn primary small', onclick: () => adModal(c) }, '+ Новое объявление')),
    adsBox));

  // Все объявления аккаунта
  const itemsBox = h('div');
  const statusSel = h('select', { style: { width: 'auto' } }, h('option', { value: '' }, 'Все статусы'), Object.entries(STATUS).map(([k, v]) => h('option', { value: k }, v)));
  let pageNo = 1;
  const loadItems = async () => {
    if (!c.connected) return itemsBox.replaceChildren(h('div', { class: 'hint' }, 'Нужно подключение к Авито'));
    itemsBox.replaceChildren(h('div', { class: 'hint' }, 'Загрузка…'));
    try {
      const r = await api('GET', `/api/cabinets/${c.id}/avito-items?page=${pageNo}${statusSel.value ? '&status=' + statusSel.value : ''}`);
      itemsBox.replaceChildren(avitoItemsTable(c, r.items, loadAds), h('div', { class: 'row', style: { marginTop: '10px' } },
        h('button', { class: 'btn small', disabled: pageNo <= 1, onclick: () => { pageNo--; loadItems(); } }, '← Назад'),
        h('span', { class: 'hint' }, `Стр. ${pageNo}`),
        h('button', { class: 'btn small', disabled: r.items.length < 50, onclick: () => { pageNo++; loadItems(); } }, 'Вперёд →')));
    } catch (e) { itemsBox.replaceChildren(h('div', { class: 'banner err' }, e.message)); }
  };
  statusSel.addEventListener('change', () => { pageNo = 1; loadItems(); });
  page.append(h('div', { class: 'card' },
    h('div', { class: 'row', style: { marginBottom: '10px' } }, h('h2', { class: 'grow', style: { margin: 0 } }, 'Все объявления на Авито', h('span', { class: 'sub' }, 'цену можно менять сразу')), statusSel,
      h('button', { class: 'btn small', onclick: loadItems }, '⟳')),
    itemsBox));

  async function loadAds() {
    try {
      const ads = await api('GET', `/api/cabinets/${c.id}/ads`);
      adsBox.replaceChildren(ads.length ? h('table', { class: 'list' },
        h('tr', {}, h('th', {}, ''), h('th', {}, 'Заголовок'), h('th', {}, 'Категория'), h('th', {}, 'Цена'), h('th', {}, 'Статус'), h('th', {}, '')),
        ads.map((a) => h('tr', { class: a.status === 'removed' ? 'removed' : '' },
          h('td', {}, h('div', { class: 'adthumb', style: { backgroundImage: a.images[0] ? `url("${encodeURI(a.images[0])}")` : '' } })),
          h('td', {}, h('div', {}, a.title), h('div', { class: 'hint' }, a.avito_id ? h('a', { href: `https://www.avito.ru/${a.avito_id}`, target: '_blank', rel: 'noopener' }, `№ ${a.avito_id}`) : 'ещё не на Авито')),
          h('td', {}, a.category || h('span', { class: 'hint' }, 'не выбрана')),
          h('td', {}, fmtPrice(a.price)),
          h('td', {}, adStatus(a)),
          h('td', { style: { textAlign: 'right', whiteSpace: 'nowrap' } },
            a.status === 'active'
              ? [h('button', { class: 'btn small', onclick: () => adModal(c, a, loadAds) }, 'Изменить'), ' ',
                 h('button', { class: 'btn small danger', onclick: async () => {
                   if (!confirm(a.avito_id ? 'Снять объявление с публикации? Оно будет убрано из фида и снято на Авито при следующей загрузке.' : 'Удалить черновик объявления?')) return;
                   try { await api('DELETE', '/api/ads/' + a.id); await loadAds(); refreshCabinetsSoon(); } catch (e) { fail(e); }
                 } }, a.avito_id ? 'Снять' : 'Удалить')]
              : [h('button', { class: 'btn small', onclick: async () => { try { await api('POST', `/api/ads/${a.id}/restore`); await loadAds(); refreshCabinetsSoon(); } catch (e) { fail(e); } } }, 'Вернуть'), ' ',
                 h('button', { class: 'btn small danger', onclick: async () => { if (!confirm('Удалить запись навсегда?')) return; await api('DELETE', `/api/ads/${a.id}?hard=1`).catch(fail); loadAds(); } }, 'Удалить')]))))
        : h('div', { class: 'empty' }, 'Здесь будут объявления, созданные в сервисе или взятые под управление из списка ниже.'));
    } catch (e) { adsBox.replaceChildren(h('div', { class: 'banner err' }, e.message)); }
  }
  loadAds(); loadItems();
}

function adStatus(a) {
  if (a.status === 'removed') return h('span', { class: 'status removed' }, 'Снято');
  const errs = (a.problems || []).filter((p) => p.level === 'error');
  const warns = (a.problems || []).filter((p) => p.level === 'warn');
  const tip = [...errs, ...warns].map((p) => `${p.level === 'error' ? '✗' : '!'} ${p.label}: ${p.msg}`).join('\n');
  if (errs.length && !a.avito_id) return h('span', { class: 'status draft', title: tip }, `Черновик · ошибок: ${errs.length}`);
  if (errs.length) return h('span', { class: 'status rejected', title: tip }, `В фиде · ошибок: ${errs.length}`);
  return h('span', { class: 'status active', title: tip || 'Готово к выгрузке' }, warns.length ? 'В фиде · есть замечания' : 'В фиде');
}

function avitoItemsTable(c, items, onImported) {
  if (!items.length) return h('div', { class: 'empty' }, 'Объявлений не найдено');
  return h('table', { class: 'list' },
    h('tr', {}, h('th', {}, 'Объявление'), h('th', {}, 'Категория'), h('th', {}, 'Цена'), h('th', {}, 'Статус'), h('th', {}, '')),
    items.map((it) => {
      const price = h('input', { type: 'number', class: 'price-edit', value: it.price ?? '' });
      const save = h('button', { class: 'btn small', title: 'Сохранить цену', onclick: (e) => busy(e.currentTarget, async () => {
        await api('POST', `/api/cabinets/${c.id}/avito-items/${it.id}/price`, { price: price.value }); toast('Цена обновлена');
      }) }, '✓');
      return h('tr', {},
        h('td', {}, h('a', { href: it.url, target: '_blank', rel: 'noopener' }, it.title), h('div', { class: 'hint' }, it.address || '')),
        h('td', {}, it.category?.name || ''),
        h('td', { style: { whiteSpace: 'nowrap' } }, it.status === 'active' ? [price, ' ', save] : fmtPrice(it.price)),
        h('td', {}, h('span', { class: 'status ' + it.status }, STATUS[it.status] || it.status)),
        h('td', { style: { textAlign: 'right' } }, it.managed_ad_id
          ? h('span', { class: 'hint' }, 'в сервисе')
          : h('button', { class: 'btn small', title: 'Добавить в фид сервиса с AvitoId, чтобы редактировать и снимать отсюда', onclick: (e) => busy(e.currentTarget, async () => {
            const ad = await api('POST', `/api/cabinets/${c.id}/avito-items/${it.id}/import`, it);
            onImported(); adModal(c, ad, onImported, 'Заполните описание, фото и обязательные поля категории — после выгрузки фид будет управлять этим объявлением.');
          }) }, 'Управлять')));
    }));
}

// ---------- справочник категорий (кеш на сессию) ----------
const catalog = { tree: null, source: null, leaves: [], specs: new Map() };
async function loadCatalog(cabId) {
  if (catalog.tree) return catalog;
  const r = await api('GET', '/api/catalog/tree?cabinet=' + cabId);
  catalog.tree = r.tree; catalog.source = r.source; catalog.leaves = [];
  (function walk(nodes, path) {
    for (const n of nodes) {
      if (n.children) walk(n.children, [...path, n.name]);
      else catalog.leaves.push({ slug: n.slug, path: [...path, n.name], text: [...path, n.name].join(' → ') });
    }
  })(r.tree, []);
  return catalog;
}
async function loadSpec(slug, cabId) {
  if (!catalog.specs.has(slug)) catalog.specs.set(slug, await api('GET', `/api/catalog/spec?slug=${encodeURIComponent(slug)}&cabinet=${cabId}`));
  return catalog.specs.get(slug);
}

function adModal(c, ad, onSaved, note) {
  const a = ad || { category_slug: null, category: '', title: '', description: '', price: '', address: '', contact_phone: '', images: [], extra: {}, extra_xml: '', avito_id: null };
  let slug = a.category_slug || null;
  let spec = null;
  const values = { ...a.extra };          // значения полей категории и ручных полей
  let images = [...a.images];
  const inputs = new Map();               // tag -> элемент (для подсветки ошибок)

  // ---- общие поля ----
  const counter = (el, max) => { const s = h('span', { class: 'counter' }); const upd = () => { s.textContent = `${el.value.length}/${max}`; s.classList.toggle('over', el.value.length > max); }; el.addEventListener('input', upd); upd(); return s; };
  const f = {
    title: h('input', { type: 'text', value: a.title, placeholder: 'Коротко: что продаёте или предлагаете' }),
    description: h('textarea', { rows: 6, value: a.description, placeholder: 'Подробно: состояние, комплектация, условия, как связаться' }),
    price: h('input', { type: 'text', inputmode: 'numeric', value: a.price ?? '' }),
    address: h('input', { type: 'text', value: a.address, placeholder: c.default_address || 'Город, улица, дом' }),
    contact_phone: h('input', { type: 'text', value: a.contact_phone, placeholder: c.contact_phone || '+7…' }),
    avito_id: h('input', { type: 'text', inputmode: 'numeric', value: a.avito_id ?? '', placeholder: 'если объявление уже есть на Авито' }),
    category: h('input', { type: 'text', value: a.category, placeholder: 'Category, как в формате Авито' }),
    extra_xml: h('textarea', { rows: 3, class: 'mono', value: a.extra_xml, placeholder: '<Models><Model>…</Model></Models>' }),
  };
  [['Title', f.title], ['Description', f.description], ['Price', f.price], ['Address', f.address], ['Category', f.category]].forEach(([t, el]) => inputs.set(t, el));
  const priceField = h('label', { class: 'field' }, h('span', {}, 'Цена, ₽ ', h('b', { class: 'req' }, '*')), f.price);

  // ---- фото ----
  const imgsBox = h('div', { class: 'imgs' });
  const fileInp = h('input', { type: 'file', accept: 'image/*', multiple: true, style: { display: 'none' }, onchange: async () => {
    const fd = new FormData(); [...fileInp.files].forEach((fl) => fd.append('images', fl));
    try { const r = await api('POST', '/api/uploads', null, { form: fd }); images.push(...r.urls); drawImgs(); check(); } catch (e) { fail(e); }
    fileInp.value = '';
  } });
  const drawImgs = () => imgsBox.replaceChildren(
    ...images.map((u, i) => h('div', { class: 'im', style: { backgroundImage: `url("${encodeURI(u)}")` }, title: i === 0 ? 'Главное фото' : u },
      h('button', { title: 'Убрать', onclick: () => { images.splice(i, 1); drawImgs(); check(); } }, '×'),
      i > 0 && h('button', { class: 'first', title: 'Сделать главным', onclick: () => { images.unshift(...images.splice(i, 1)); drawImgs(); } }, '★'))),
    h('div', { class: 'add', title: 'Загрузить фото', onclick: () => fileInp.click() }, '+'),
    h('button', { class: 'btn small', style: { alignSelf: 'center' }, onclick: () => { const u = prompt('Ссылка на фото (https://…)'); if (u) { images.push(u.trim()); drawImgs(); check(); } } }, 'по ссылке'));
  drawImgs();
  inputs.set('Images', imgsBox);

  // ---- категория ----
  const catBox = h('div', { class: 'catbox' });
  const fieldsBox = h('div');
  const manualBox = h('div');

  function drawCategory() {
    if (slug && spec) {
      catBox.replaceChildren(h('div', { class: 'row' },
        h('div', { class: 'grow catpath' }, (spec.path?.length ? spec.path : [spec.fixed?.Category || slug]).join(' → ')),
        h('button', { class: 'btn small', onclick: () => { slug = null; spec = null; drawCategory(); drawFields(); check(); } }, 'Сменить')));
      return;
    }
    const search = h('input', { type: 'text', placeholder: 'Начните вводить: квартира, диван, ремонт, вакансия…' });
    const list = h('div', { class: 'catlist' });
    const draw = () => {
      const q = search.value.trim().toLowerCase();
      const found = catalog.leaves.filter((l) => !q || l.text.toLowerCase().includes(q)).slice(0, 80);
      list.replaceChildren(...found.map((l) => h('div', { class: 'catitem', onclick: () => pick(l.slug) }, l.text)),
        !found.length && h('div', { class: 'hint' }, 'Ничего не найдено. Можно заполнить категорию вручную в разделе «Дополнительно».'));
    };
    search.addEventListener('input', draw);
    catBox.replaceChildren(search, list,
      catalog.source === 'builtin' && h('div', { class: 'hint', style: { marginTop: '6px' } },
        'Встроенный справочник частых категорий. Когда подключите аккаунт Авито, сервис попробует загрузить полный справочник с Авито.'));
    draw();
    setTimeout(() => search.focus(), 50);
  }

  async function pick(s) {
    try {
      spec = await loadSpec(s, c.id); slug = s;
      if (spec.error) toast(spec.error, { title: 'Поля категории не загрузились', error: true });
      drawCategory(); drawFields(); check();
    } catch (e) { fail(e); }
  }

  function fieldInput(fd) {
    const v = values[fd.tag] ?? '';
    const set = (val) => { values[fd.tag] = val; check(); };
    let el;
    if (fd.values?.length && fd.multiple) {
      const chosen = new Set(String(v).split('|').map((x) => x.trim()).filter(Boolean));
      el = h('div', { class: 'checks' }, fd.values.map((opt) => h('label', {},
        h('input', { type: 'checkbox', checked: chosen.has(opt), onchange: (e) => { e.target.checked ? chosen.add(opt) : chosen.delete(opt); set([...chosen].join('|')); } }), ' ', opt)));
    } else if (fd.values?.length && (fd.strict || fd.values.length <= 12)) {
      el = h('select', { onchange: (e) => set(e.target.value) },
        h('option', { value: '' }, '— выберите —'),
        fd.values.map((opt) => h('option', { value: opt, selected: opt === v }, opt)),
        v && !fd.values.includes(v) && h('option', { value: v, selected: true }, v + ' (не из списка)'));
    } else if (fd.values?.length) {
      const id = 'dl-' + fd.tag;
      el = h('div', {}, h('input', { type: 'text', list: id, value: v, oninput: (e) => set(e.target.value) }), h('datalist', { id }, fd.values.map((opt) => h('option', { value: opt }))));
    } else if (fd.type === 'textarea') {
      el = h('textarea', { rows: 3, value: v, oninput: (e) => set(e.target.value) });
    } else {
      el = h('input', { type: 'text', inputmode: fd.type === 'number' ? 'decimal' : undefined, value: v, oninput: (e) => set(e.target.value) });
    }
    inputs.set(fd.tag, el);
    return h('label', { class: 'field' },
      h('span', {}, fd.label, fd.unit ? `, ${fd.unit}` : '', fd.required ? h('b', { class: 'req' }, ' *') : ''),
      el, fd.hint && h('div', { class: 'hint' }, fd.hint));
  }

  function drawFields() {
    for (const k of [...inputs.keys()]) if (!['Title', 'Description', 'Price', 'Address', 'Category', 'Images'].includes(k)) inputs.delete(k);
    priceField.style.display = spec?.base?.price === false ? 'none' : '';
    const specTags = new Set((spec?.fields || []).map((x) => x.tag));
    fieldsBox.replaceChildren(spec?.fields?.length
      ? h('div', {}, h('div', { class: 'section' }, 'Параметры категории'),
          spec.source === 'builtin' && h('div', { class: 'hint', style: { marginBottom: '8px' } }, 'Списки значений — подсказки по формату Авито. Звёздочкой отмечены поля, без которых Авито обычно не принимает объявление.'),
          h('div', { class: 'grid2' }, spec.fields.map(fieldInput)))
      : slug ? h('div', { class: 'hint' }, 'У этой категории нет дополнительных полей.') : null);
    // ручные поля: всё, что есть в объявлении, но не описано справочником
    manualBox.replaceChildren();
    const fixedTags = new Set(Object.keys(spec?.fixed || {}));
    for (const [k, v] of Object.entries(values)) if (!specTags.has(k) && !fixedTags.has(k)) addKv(k, v);
  }

  const addKv = (k = '', v = '') => {
    const kIn = h('input', { type: 'text', value: k, placeholder: 'Поле (тег из формата Авито)' });
    const vIn = h('input', { type: 'text', value: v, placeholder: 'Значение' });
    let prev = k;
    const sync = () => { if (prev && prev !== kIn.value) delete values[prev]; prev = kIn.value.trim(); if (prev) values[prev] = vIn.value; check(); };
    kIn.addEventListener('change', sync); vIn.addEventListener('input', sync);
    const row = h('div', { class: 'kv' }, kIn, vIn, h('button', { class: 'icon-btn', onclick: () => { delete values[kIn.value.trim()]; row.remove(); check(); } }, '×'));
    manualBox.append(row);
  };

  // ---- проверка ----
  const problemsBox = h('div', { class: 'problems' });
  const body = () => {
    const fixed = new Set(Object.keys(spec?.fixed || {}));
    const extra = Object.fromEntries(Object.entries(values).filter(([k, v]) => !fixed.has(k) && String(v).trim()));
    return { category_slug: slug, category: f.category.value, title: f.title.value, description: f.description.value, price: f.price.value,
      address: f.address.value, contact_phone: f.contact_phone.value, avito_id: f.avito_id.value || null, images, extra, extra_xml: f.extra_xml.value };
  };
  let problems = [];
  let tCheck;
  function check() {
    clearTimeout(tCheck);
    tCheck = setTimeout(async () => {
      try { problems = (await api('POST', `/api/cabinets/${c.id}/ads/validate`, body())).problems; drawProblems(); } catch {}
    }, 350);
  }
  function drawProblems() {
    for (const el of inputs.values()) el.classList?.remove('invalid', 'warning');
    for (const p of problems) inputs.get(p.tag)?.classList?.add(p.level === 'error' ? 'invalid' : 'warning');
    const errs = problems.filter((p) => p.level === 'error'), warns = problems.filter((p) => p.level === 'warn');
    problemsBox.replaceChildren(
      !problems.length ? h('div', { class: 'ok' }, '✓ Всё заполнено, объявление готово к выгрузке на Авито') : null,
      errs.length ? h('div', { class: 'errs' }, h('b', {}, `Не заполнено или ошибка (${errs.length}):`), h('ul', {}, errs.map((p) => h('li', {}, `${p.label}: ${p.msg}`)))) : null,
      warns.length ? h('div', { class: 'warns' }, h('b', {}, 'Стоит проверить:'), h('ul', {}, warns.map((p) => h('li', {}, `${p.label}: ${p.msg}`)))) : null);
  }
  [f.title, f.description, f.price, f.address, f.category].forEach((el) => el.addEventListener('input', check));

  const save = async (btn) => busy(btn, async () => {
    const saved = ad?.id ? await api('PUT', '/api/ads/' + ad.id, body()) : await api('POST', `/api/cabinets/${c.id}/ads`, body());
    close();
    const errs = saved.problems.filter((p) => p.level === 'error').length;
    if (!errs) toast('Сохранено. Нажмите «Выгрузить на Авито», чтобы отправить изменения.');
    else if (saved.avito_id) toast(`Сохранено, но есть ошибки (${errs}). Объявление уже на Авито и останется в фиде — Авито может отклонить изменения.`, { error: true, timeout: 9000 });
    else toast(`Сохранено как черновик: на Авито не попадёт, пока не исправите ошибки (${errs}).`, { timeout: 9000 });
    refreshCabinetsSoon();
    if (onSaved) onSaved(); else if (state.tab === 'ads') renderContent();
  });

  const close = modal(ad?.id ? 'Редактирование объявления' : 'Новое объявление', h('div', { class: 'adform' },
    note && h('div', { class: 'banner info' }, note),
    h('div', { class: 'section' }, 'Категория'), catBox,
    h('div', { class: 'section' }, 'Объявление'),
    h('label', { class: 'field' }, h('span', {}, 'Заголовок ', h('b', { class: 'req' }, '*'), ' ', counter(f.title, 50)), f.title),
    h('label', { class: 'field' }, h('span', {}, 'Описание ', h('b', { class: 'req' }, '*'), ' ', counter(f.description, 7500)), f.description),
    h('div', { class: 'grid2' }, priceField, h('label', { class: 'field' }, h('span', {}, 'Телефон'), f.contact_phone)),
    h('label', { class: 'field' }, h('span', {}, 'Адрес ', h('b', { class: 'req' }, '*')), f.address),
    h('div', { class: 'field' }, h('div', { class: 'hint', style: { marginBottom: '6px' } }, 'Фото (первое — главное)'), imgsBox, fileInp),
    fieldsBox,
    h('details', { class: 'more' }, h('summary', {}, 'Дополнительно'),
      h('label', { class: 'field' }, h('span', {}, 'AvitoId'), f.avito_id),
      !slug && h('label', { class: 'field' }, h('span', {}, 'Категория вручную (если её нет в справочнике)'), f.category),
      h('div', { class: 'row', style: { marginBottom: '6px' } }, h('div', { class: 'grow hint' }, 'Другие поля формата Авито. Несколько значений — через «|». ',
        h('a', { href: 'https://autoload.avito.ru/format/', target: '_blank', rel: 'noopener' }, 'Справочник полей')),
        h('button', { class: 'btn small', onclick: () => addKv() }, '+ поле')),
      manualBox,
      h('label', { class: 'field', style: { marginTop: '10px' } }, h('span', {}, 'Произвольный XML (для сложных полей)'), f.extra_xml)),
    problemsBox),
    [h('button', { class: 'btn', onclick: () => close() }, 'Отмена'), h('button', { class: 'btn primary', onclick: (e) => save(e.currentTarget) }, 'Сохранить')], { wide: true });

  (async () => {
    try {
      await loadCatalog(c.id);
      if (slug) { try { spec = await loadSpec(slug, c.id); } catch { slug = null; } }
    } catch (e) { fail(e); }
    drawCategory(); drawFields(); check();
  })();
}

async function reportModal(c) {
  const body = h('div', {}, h('div', { class: 'hint' }, 'Загрузка…'));
  modal('Отчёт автозагрузки', body, null, { wide: true });
  try {
    const r = await api('GET', `/api/cabinets/${c.id}/autoload/report`);
    const rep = r.report || {};
    body.replaceChildren(
      h('div', { class: 'card' },
        h('div', {}, 'Статус: ', h('b', {}, rep.status || '—')),
        rep.started_at && h('div', { class: 'hint' }, 'Начало: ', new Date(rep.started_at).toLocaleString('ru-RU')),
        rep.finished_at && h('div', { class: 'hint' }, 'Окончание: ', new Date(rep.finished_at).toLocaleString('ru-RU')),
        rep.section_stats && h('pre', { class: 'mono', style: { whiteSpace: 'pre-wrap' } }, JSON.stringify(rep.section_stats, null, 2))),
      r.items?.length ? h('table', { class: 'list' },
        h('tr', {}, h('th', {}, 'Id в фиде'), h('th', {}, 'AvitoId'), h('th', {}, 'Статус'), h('th', {}, 'Сообщения')),
        r.items.map((it) => h('tr', {},
          h('td', { class: 'mono' }, it.ad_id), h('td', {}, it.avito_id ? h('a', { href: it.url || `https://www.avito.ru/${it.avito_id}`, target: '_blank', rel: 'noopener' }, it.avito_id) : '—'),
          h('td', {}, it.section || it.status || ''),
          h('td', { class: 'hint' }, (it.messages || []).map((m) => h('div', {}, m.description || m.title || JSON.stringify(m))))))) : h('div', { class: 'hint' }, 'Подробностей по объявлениям нет'));
  } catch (e) { body.replaceChildren(h('div', { class: 'banner err' }, e.message)); }
}

// ---------------- settings ----------------
function renderSettings(content) {
  const c = curCab();
  const f = {
    name: h('input', { type: 'text', value: c.name }),
    client_id: h('input', { type: 'text', value: c.client_id, autocomplete: 'off' }),
    client_secret: h('input', { type: 'password', placeholder: c.has_secret ? '•••••••• (сохранён, введите новый, чтобы заменить)' : '', autocomplete: 'new-password' }),
    contact_phone: h('input', { type: 'text', value: c.contact_phone }),
    default_address: h('input', { type: 'text', value: c.default_address }),
  };
  let color = c.color;
  const colors = h('div', { class: 'colors' });
  const drawColors = () => colors.replaceChildren(...COLORS.map((col) => h('span', { class: 'c' + (col === color ? ' sel' : ''), style: { background: col }, onclick: () => { color = col; drawColors(); } })));
  drawColors();
  const saveBtn = h('button', { class: 'btn primary', onclick: () => busy(saveBtn, async () => {
    await api('PUT', '/api/cabinets/' + c.id, { name: f.name.value, color, client_id: f.client_id.value, client_secret: f.client_secret.value, contact_phone: f.contact_phone.value, default_address: f.default_address.value });
    await loadCabinets(); toast('Сохранено'); render();
  }) }, 'Сохранить');
  const connectBtn = h('button', { class: 'btn', onclick: () => busy(connectBtn, async () => {
    if (f.client_secret.value || f.client_id.value !== c.client_id) await api('PUT', '/api/cabinets/' + c.id, { client_id: f.client_id.value, client_secret: f.client_secret.value });
    const r = await api('POST', `/api/cabinets/${c.id}/connect`);
    toast(`Аккаунт: ${r.account.name || r.account.id}. Вебхук: ${r.webhook}`, { title: 'Подключено', timeout: 9000 });
    await loadCabinets(); await loadChats(); render();
  }) }, 'Проверить и подключить');

  const page = h('div', { class: 'page' },
    c.last_error && h('div', { class: 'banner err' }, 'Последняя ошибка: ', c.last_error),
    h('div', { class: 'card' }, h('h2', {}, 'Кабинет'),
      h('div', { class: 'grid2' }, h('label', { class: 'field' }, h('span', {}, 'Название'), f.name), h('div', { class: 'field' }, h('span', { class: 'hint' }, 'Цвет'), colors)),
      h('div', { class: 'grid2' },
        h('label', { class: 'field' }, h('span', {}, 'Телефон для объявлений по умолчанию'), f.contact_phone),
        h('label', { class: 'field' }, h('span', {}, 'Адрес по умолчанию'), f.default_address)),
      saveBtn),
    h('div', { class: 'card' }, h('h2', {}, 'Подключение к Авито по API'),
      h('p', { class: 'hint' }, 'Ключи берутся в личном кабинете Авито: «Профиль → Для профессионалов → API» (раздел доступен на тарифах с API). Один кабинет — один аккаунт Авито.'),
      h('div', { class: 'grid2' }, h('label', { class: 'field' }, h('span', {}, 'client_id'), f.client_id), h('label', { class: 'field' }, h('span', {}, 'client_secret'), f.client_secret)),
      h('div', { class: 'row' }, connectBtn,
        c.connected ? h('span', { class: 'status active' }, `Подключён: ${c.avito_name || ''} (id ${c.avito_user_id})`) : h('span', { class: 'status removed' }, 'Не подключён'))),
    h('div', { class: 'card' }, h('h2', {}, 'Получение сообщений'),
      h('p', {}, 'Вебхук: ', c.webhook_url ? h('span', { class: 'status active' }, 'подключён') : h('span', { class: 'status' }, 'нет — используется опрос каждые 30 сек.')),
      h('div', { class: 'row' },
        h('button', { class: 'btn', disabled: !c.connected, onclick: (e) => busy(e.currentTarget, async () => { await api('POST', `/api/cabinets/${c.id}/webhook`); await loadCabinets(); renderContent(); toast('Вебхук подключён'); }) }, 'Подключить вебхук'),
        c.webhook_url && h('button', { class: 'btn danger', onclick: (e) => busy(e.currentTarget, async () => { await api('DELETE', `/api/cabinets/${c.id}/webhook`); await loadCabinets(); renderContent(); }) }, 'Отключить'))),
    h('div', { class: 'card' }, h('h2', {}, 'Автозагрузка объявлений'),
      h('p', { class: 'hint' }, 'Авито не даёт создавать объявления напрямую через API — публикация, правка и снятие идут через Автозагрузку. Сервис формирует XML-фид, Авито забирает его по расписанию или по кнопке «Выгрузить».'),
      h('label', { class: 'field' }, h('span', {}, 'Адрес фида этого кабинета'), h('div', { class: 'mono' }, state.publicUrl ? c.feed_url : 'появится после настройки PUBLIC_URL')),
      h('div', { class: 'row' },
        h('button', { class: 'btn', disabled: !c.connected || !state.publicUrl, onclick: (e) => busy(e.currentTarget, async () => { const r = await api('POST', `/api/cabinets/${c.id}/autoload/connect`); toast('Фид прописан в настройках автозагрузки: ' + r.feed_url, { timeout: 9000 }); }) }, 'Прописать фид в Автозагрузку Авито'),
        state.publicUrl && h('a', { href: c.feed_url, target: '_blank', rel: 'noopener' }, 'Открыть фид')),
      h('p', { class: 'hint' }, 'Если кнопка вернёт ошибку — скопируйте адрес фида и вставьте его вручную на autoload.avito.ru → Настройки.')),
    h('div', { class: 'card' }, h('h2', {}, 'Опасная зона'),
      h('button', { class: 'btn danger', onclick: async () => {
        if (!confirm(`Удалить кабинет «${c.name}» вместе с перепиской и объявлениями сервиса? На самом Авито ничего не удалится.`)) return;
        try { await api('DELETE', '/api/cabinets/' + c.id); await loadCabinets(); switchCabinet('all'); } catch (e) { fail(e); }
      } }, 'Удалить кабинет')));
  content.append(page);
}

function cabinetModal() {
  const name = h('input', { type: 'text', placeholder: 'Например: Недвижимость', autofocus: true });
  const cid = h('input', { type: 'text', autocomplete: 'off' });
  const secret = h('input', { type: 'password', autocomplete: 'new-password' });
  let color = COLORS[state.cabinets.length % COLORS.length];
  const colors = h('div', { class: 'colors' });
  const draw = () => colors.replaceChildren(...COLORS.map((col) => h('span', { class: 'c' + (col === color ? ' sel' : ''), style: { background: col }, onclick: () => { color = col; draw(); } })));
  draw();
  const create = (btn) => busy(btn, async () => {
    const c = await api('POST', '/api/cabinets', { name: name.value, color, client_id: cid.value, client_secret: secret.value });
    close();
    await loadCabinets();
    if (cid.value && secret.value) {
      try { const r = await api('POST', `/api/cabinets/${c.id}/connect`); toast(`Аккаунт: ${r.account.name || r.account.id}`, { title: 'Подключено' }); await loadCabinets(); }
      catch (e) { toast(e.message, { title: 'Кабинет создан, но подключиться не удалось', error: true, timeout: 10000 }); }
    }
    state.tab = 'settings';
    await switchCabinet(c.id);
  });
  const close = modal('Новый кабинет', h('div', {},
    h('label', { class: 'field' }, h('span', {}, 'Название'), name),
    h('div', { class: 'field' }, h('span', { class: 'hint' }, 'Цвет'), colors),
    h('p', { class: 'hint' }, 'Ключи API можно ввести сейчас или позже в настройках кабинета.'),
    h('label', { class: 'field' }, h('span', {}, 'client_id'), cid),
    h('label', { class: 'field' }, h('span', {}, 'client_secret'), secret)),
    [h('button', { class: 'btn', onclick: () => close() }, 'Отмена'), h('button', { class: 'btn primary', onclick: (e) => create(e.currentTarget) }, 'Создать')]);
}

// ---------------- modal ----------------
function modal(title, body, footer, { wide } = {}) {
  const root = $('#modal-root');
  const close = () => { ov.remove(); document.removeEventListener('keydown', onKey); };
  const onKey = (e) => { if (e.key === 'Escape') close(); };
  const ov = h('div', { class: 'overlay', onmousedown: (e) => { if (e.target === ov) close(); } },
    h('div', { class: 'modal' + (wide ? ' wide' : '') },
      h('div', { class: 'mh' }, h('h3', {}, title), h('button', { class: 'icon-btn', onclick: close }, '✕')),
      h('div', { class: 'mb' }, body),
      footer && h('div', { class: 'mf' }, footer)));
  root.append(ov);
  document.addEventListener('keydown', onKey);
  return close;
}

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && state.active?.unread) markRead(state.active);
});

boot().catch(fail);
