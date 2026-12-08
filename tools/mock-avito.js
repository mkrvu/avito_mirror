// Мок API Авито для локальной проверки интерфейса без настоящих ключей.
// Запуск:  npm run mock   (порт 4010), затем сервис с AVITO_API_BASE=http://localhost:4010
// Любые client_id/client_secret подходят; разный client_id = разный аккаунт.
// Новое входящее сообщение: curl -X POST localhost:4010/mock/incoming -d client_id=demo1
import http from 'node:http';

const PORT = Number(process.env.MOCK_PORT || 4010);
const accounts = new Map(); // client_id -> account
const tokens = new Map(); // token -> client_id
let seq = 1000;
const now = () => Math.floor(Date.now() / 1000);

function account(clientId) {
  if (!accounts.has(clientId)) {
    const id = 100000 + accounts.size + 1;
    const acc = { id, name: `Аккаунт ${clientId}`, items: [], chats: [], webhooks: new Set(), autoload: { autoload_enabled: false, feeds_data: [], schedule: [] } };
    const titles = ['Диван угловой', 'Ремонт квартир под ключ', 'Велосипед горный', 'Сдам 2-к квартиру'];
    for (let i = 0; i < 4; i++) acc.items.push({ id: id * 10 + i, title: `${titles[i]} (${clientId})`, price: 1000 * (i + 3), status: i === 3 ? 'old' : 'active', url: `https://www.avito.ru/item/${id * 10 + i}`, address: 'Москва, ул. Примерная, 1', category: { id: 1, name: 'Для дома и дачи' } });
    for (let i = 0; i < 3; i++) {
      const chat = { id: `u2i-${clientId}-${i}`, created: now() - 86400 * (i + 1), updated: now() - 3600 * i,
        context: { type: 'item', value: { id: acc.items[i].id, title: acc.items[i].title, url: acc.items[i].url, price_string: acc.items[i].price + ' ₽', images: { main: { '140x105': `https://picsum.photos/seed/${clientId}${i}/140/105` } } } },
        users: [{ id, name: acc.name }, { id: 900 + i, name: ['Иван', 'Мария', 'Олег'][i], public_user_profile: { avatar: { default: '' } } }], messages: [] };
      chat.messages.push({ id: String(seq++), author_id: 900 + i, created: now() - 7200 * (i + 1), type: 'text', direction: 'in', is_read: i > 0, content: { text: 'Здравствуйте! Ещё актуально?' } });
      if (i > 0) chat.messages.push({ id: String(seq++), author_id: id, created: now() - 7000 * (i + 1), type: 'text', direction: 'out', is_read: true, content: { text: 'Да, актуально.' } });
      acc.chats.push(chat);
    }
    accounts.set(clientId, acc);
  }
  return accounts.get(clientId);
}

const send = (res, code, body) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)); };
const readBody = (req) => new Promise((r) => { const ch = []; req.on('data', (c) => ch.push(c)); req.on('end', () => r(Buffer.concat(ch))); });
const lastMsg = (chat) => chat.messages[chat.messages.length - 1];
const chatOut = (c) => ({ id: c.id, created: c.created, updated: c.updated, context: c.context, users: c.users, last_message: lastMsg(c) });

function incoming(acc, text) {
  const chat = acc.chats[Math.floor(Math.random() * acc.chats.length)];
  const other = chat.users[1];
  const m = { id: String(seq++), author_id: other.id, created: now(), type: 'text', direction: 'in', is_read: false, content: { text } };
  chat.messages.push(m); chat.updated = now();
  for (const url of acc.webhooks) {
    fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: 'evt' + seq, version: 'v3.0.0', timestamp: now(), payload: { type: 'message', value: { id: m.id, chat_id: chat.id, user_id: acc.id, author_id: other.id, created: m.created, type: 'text', chat_type: 'u2i', content: m.content, item_id: chat.context.value.id } } }) }).catch(() => {});
  }
  return m;
}

http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  const p = url.pathname.replace(/\/+$/, '');
  const raw = await readBody(req);
  console.log(req.method, url.pathname);

  if (p === '/token') {
    const f = new URLSearchParams(raw.toString());
    if (!f.get('client_id') || !f.get('client_secret')) return send(res, 400, { error: 'invalid_client' });
    if (f.get('client_secret') === 'bad') return send(res, 400, { error: 'invalid_client', error_description: 'wrong secret' });
    const t = 'tok_' + Math.random().toString(36).slice(2);
    tokens.set(t, f.get('client_id'));
    account(f.get('client_id'));
    return send(res, 200, { access_token: t, expires_in: 86400, token_type: 'Bearer' });
  }
  if (p === '/mock/incoming') {
    const f = new URLSearchParams(raw.toString());
    const acc = account(f.get('client_id') || 'demo1');
    return send(res, 200, incoming(acc, f.get('text') || 'Можно посмотреть сегодня вечером?'));
  }

  const auth = (req.headers.authorization || '').replace('Bearer ', '');
  const cid = tokens.get(auth);
  if (!cid) return send(res, 401, { error: { code: 401, message: 'Unauthorized' } });
  const acc = account(cid);
  const json = () => { try { return JSON.parse(raw.toString() || '{}'); } catch { return {}; } };
  let m;

  if (p === '/core/v1/accounts/self') return send(res, 200, { id: acc.id, name: acc.name, email: `${cid}@example.com`, phone: '+79990000000' });
  if (p === '/core/v1/items') {
    const st = (url.searchParams.get('status') || 'active').split(',');
    return send(res, 200, { meta: { page: 1, per_page: 50 }, resources: acc.items.filter((i) => st.includes(i.status)) });
  }
  if ((m = p.match(/^\/core\/v1\/items\/(\d+)\/update_price$/))) {
    const it = acc.items.find((i) => i.id === Number(m[1])); if (!it) return send(res, 404, { error: { message: 'not found' } });
    it.price = json().price; return send(res, 200, { result: { success: true } });
  }
  if ((m = p.match(/^\/messenger\/v2\/accounts\/\d+\/chats$/))) {
    const list = [...acc.chats].sort((a, b) => b.updated - a.updated).map(chatOut);
    return send(res, 200, { chats: list });
  }
  if ((m = p.match(/^\/messenger\/v2\/accounts\/\d+\/chats\/([^/]+)$/))) {
    const c = acc.chats.find((x) => x.id === m[1]); return c ? send(res, 200, chatOut(c)) : send(res, 404, {});
  }
  if ((m = p.match(/^\/messenger\/v3\/accounts\/\d+\/chats\/([^/]+)\/messages$/))) {
    const c = acc.chats.find((x) => x.id === m[1]); return c ? send(res, 200, [...c.messages].reverse()) : send(res, 404, {});
  }
  if ((m = p.match(/^\/messenger\/v1\/accounts\/\d+\/chats\/([^/]+)\/messages(\/image)?$/))) {
    const c = acc.chats.find((x) => x.id === m[1]); if (!c) return send(res, 404, {});
    const b = json();
    const msg = m[2]
      ? { id: String(seq++), author_id: acc.id, created: now(), type: 'image', direction: 'out', content: { image: { sizes: { '640x480': `https://picsum.photos/seed/${b.image_id}/640/480` } } } }
      : { id: String(seq++), author_id: acc.id, created: now(), type: 'text', direction: 'out', content: { text: b.message?.text } };
    c.messages.push(msg); c.updated = now();
    setTimeout(() => incoming(acc, 'Спасибо, понял!'), 4000);
    return send(res, 200, msg);
  }
  if ((m = p.match(/^\/messenger\/v1\/accounts\/\d+\/chats\/([^/]+)\/read$/))) {
    const c = acc.chats.find((x) => x.id === m[1]); c?.messages.forEach((x) => { if (x.direction === 'in') x.is_read = true; });
    return send(res, 200, { ok: true });
  }
  if (p.match(/^\/messenger\/v1\/accounts\/\d+\/uploadImages$/)) return send(res, 200, { ['img' + seq++]: { '640x480': 'https://picsum.photos/640/480' } });
  if (p === '/messenger/v3/webhook') { acc.webhooks.add(json().url); return send(res, 200, { ok: true }); }
  if (p === '/messenger/v1/webhook/unsubscribe') { acc.webhooks.delete(json().url); return send(res, 200, { ok: true }); }

  if (p === '/autoload/v1/profile') {
    if (req.method === 'POST') { acc.autoload = json(); return send(res, 200, { ok: true }); }
    return send(res, 200, acc.autoload);
  }
  if (p === '/autoload/v1/upload') {
    const feed = acc.autoload.feeds_data?.[0]?.feed_url;
    if (feed) fetch(feed).then((r) => r.text()).then((x) => console.log('[mock] фид получен, объявлений:', (x.match(/<Ad>/g) || []).length)).catch((e) => console.log('[mock] фид недоступен', e.message));
    return send(res, 200, { ok: true });
  }
  if (p === '/autoload/v2/reports/last_completed_report') return send(res, 200, { report_id: 1, status: 'success', started_at: new Date().toISOString(), finished_at: new Date().toISOString(), section_stats: { count: 0 } });
  if (p.match(/^\/autoload\/v2\/reports\/\d+\/items$/)) return send(res, 200, { items: [] });
  // Справочник категорий (формат — предположение, как в src/catalog.js). Включается MOCK_CATALOG=1,
  // иначе 404 — тогда сервис берёт встроенный справочник.
  if (p === '/autoload/v1/user-docs/tree') {
    if (!process.env.MOCK_CATALOG) return send(res, 404, { error: { message: 'not found' } });
    return send(res, 200, { categories: [{ name: 'Хобби и отдых', slug: 'hobby', nested: [{ name: 'Велосипеды', slug: 'bicycles', show_fields: true }] }] });
  }
  if ((m = p.match(/^\/autoload\/v1\/user-docs\/node\/([^/]+)\/fields$/))) {
    if (!process.env.MOCK_CATALOG) return send(res, 404, { error: { message: 'not found' } });
    return send(res, 200, { fields: [
      { tag: 'Category', label: 'Категория', required: true, content: [{ field_type: 'select', values: [{ value: 'Велосипеды' }] }] },
      { tag: 'Title', label: 'Название', required: true },
      { tag: 'VehicleType', label: 'Вид велосипеда', required: true, content: [{ field_type: 'select', values: [{ value: 'Горные' }, { value: 'Городские' }, { value: 'Детские' }] }] },
      { tag: 'WheelDiameter', label: 'Диаметр колёс', type: 'integer' },
    ] });
  }
  if (p === '/autoload/v2/items/avito_ids') {
    const ids = (url.searchParams.get('query') || '').split(',').filter(Boolean);
    return send(res, 200, { items: ids.map((ad_id, i) => ({ ad_id, avito_id: 5000000 + seq++ + i })) });
  }
  send(res, 404, { error: { message: 'mock: unknown endpoint ' + p } });
}).listen(PORT, () => console.log(`Мок API Авито: http://localhost:${PORT}`));
