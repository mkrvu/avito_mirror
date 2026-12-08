// Клиент API Авито (https://developers.avito.ru/api-catalog).
// Один экземпляр на кабинет; токен client_credentials кешируется в БД.
import { db } from './db.js';
import { config } from './config.js';

export class AvitoError extends Error {
  constructor(status, body, where) {
    const detail = typeof body === 'string' ? body : (body?.error?.message || body?.message || body?.error_description || body?.error || JSON.stringify(body));
    super(`Авито ответил ${status} на ${where}: ${String(detail).slice(0, 500)}`);
    this.status = status;
    this.body = body;
  }
}

const refreshing = new Map(); // cabinetId -> Promise<token>

async function parse(res) {
  const text = await res.text();
  if (!text) return null;
  try { return JSON.parse(text); } catch { return text; }
}

export class Avito {
  constructor(cabinet) {
    this.cab = cabinet;
  }

  get userId() {
    if (!this.cab.avito_user_id) throw new Error('Кабинет не подключён к Авито: нажмите «Проверить и подключить» в настройках');
    return this.cab.avito_user_id;
  }

  async token(force = false) {
    const c = this.cab;
    if (!force && c.access_token && c.token_expires_at > Date.now() / 1000 + 60) return c.access_token;
    if (refreshing.has(c.id)) return refreshing.get(c.id);
    const p = (async () => {
      if (!c.client_id || !c.client_secret) throw new Error('Не заданы client_id и client_secret кабинета');
      const res = await fetch(`${config.avitoApiBase}/token`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ grant_type: 'client_credentials', client_id: c.client_id, client_secret: c.client_secret }),
      });
      const body = await parse(res);
      if (!res.ok || !body?.access_token) throw new AvitoError(res.status, body, 'получение токена');
      const exp = Math.floor(Date.now() / 1000) + Number(body.expires_in || 86400);
      db.prepare('UPDATE cabinets SET access_token=?, token_expires_at=? WHERE id=?').run(body.access_token, exp, c.id);
      c.access_token = body.access_token;
      c.token_expires_at = exp;
      return body.access_token;
    })();
    refreshing.set(c.id, p);
    try { return await p; } finally { refreshing.delete(c.id); }
  }

  async request(method, path, { query, json, formData, retry = true } = {}) {
    const url = new URL(config.avitoApiBase + path);
    if (query) for (const [k, v] of Object.entries(query)) if (v !== undefined && v !== null && v !== '') url.searchParams.set(k, v);
    const headers = { Authorization: `Bearer ${await this.token()}` };
    let body;
    if (json !== undefined) { headers['Content-Type'] = 'application/json'; body = JSON.stringify(json); }
    if (formData) body = formData;
    const res = await fetch(url, { method, headers, body });
    if (res.status === 401 && retry) {
      await this.token(true);
      return this.request(method, path, { query, json, formData, retry: false });
    }
    if (res.status === 429 && retry) {
      const wait = Math.min(Number(res.headers.get('retry-after') || 2), 10) * 1000;
      await new Promise((r) => setTimeout(r, wait));
      return this.request(method, path, { query, json, formData, retry: false });
    }
    const data = await parse(res);
    if (!res.ok) throw new AvitoError(res.status, data, `${method} ${path}`);
    return data;
  }

  // ---------- Аккаунт ----------
  self() { return this.request('GET', '/core/v1/accounts/self'); }

  // ---------- Объявления ----------
  listItems({ page = 1, perPage = 50, status = 'active,old,blocked,rejected,removed' } = {}) {
    return this.request('GET', '/core/v1/items', { query: { page, per_page: perPage, status } });
  }
  itemInfo(itemId) { return this.request('GET', `/core/v1/accounts/${this.userId}/items/${itemId}/`); }
  updatePrice(itemId, price) { return this.request('POST', `/core/v1/items/${itemId}/update_price`, { json: { price: Number(price) } }); }

  // ---------- Автозагрузка ----------
  autoloadProfile() { return this.request('GET', '/autoload/v1/profile'); }
  saveAutoloadProfile(profile) { return this.request('POST', '/autoload/v1/profile', { json: profile }); }
  autoloadUpload() { return this.request('POST', '/autoload/v1/upload'); }
  lastReport() { return this.request('GET', '/autoload/v2/reports/last_completed_report'); }
  reportItems(reportId, page = 0) { return this.request('GET', `/autoload/v2/reports/${reportId}/items`, { query: { page, per_page: 200 } }); }
  // Справочник категорий и полей. Пути не подтверждены на реальном аккаунте — см. catalog.js.
  catalogTree() { return this.request('GET', '/autoload/v1/user-docs/tree'); }
  catalogFields(nodeSlug) { return this.request('GET', `/autoload/v1/user-docs/node/${encodeURIComponent(nodeSlug)}/fields`); }
  avitoIdsByAdIds(adIds) { return this.request('GET', '/autoload/v2/items/avito_ids', { query: { query: adIds.join(',') } }); }

  // ---------- Мессенджер ----------
  chats({ limit = 100, offset = 0, unreadOnly = false } = {}) {
    return this.request('GET', `/messenger/v2/accounts/${this.userId}/chats`, {
      query: { limit, offset, chat_types: 'u2i,u2u', unread_only: unreadOnly ? 'true' : undefined },
    });
  }
  chat(chatId) { return this.request('GET', `/messenger/v2/accounts/${this.userId}/chats/${chatId}`); }
  async messages(chatId, { limit = 100, offset = 0 } = {}) {
    const r = await this.request('GET', `/messenger/v3/accounts/${this.userId}/chats/${chatId}/messages/`, { query: { limit, offset } });
    return Array.isArray(r) ? r : (r?.messages || []);
  }
  sendText(chatId, text) {
    return this.request('POST', `/messenger/v1/accounts/${this.userId}/chats/${chatId}/messages`, { json: { message: { text }, type: 'text' } });
  }
  async uploadImage(buffer, filename, mime) {
    const fd = new FormData();
    fd.append('uploadfile[]', new Blob([buffer], { type: mime || 'image/jpeg' }), filename || 'image.jpg');
    const r = await this.request('POST', `/messenger/v1/accounts/${this.userId}/uploadImages`, { formData: fd });
    const imageId = r && Object.keys(r)[0];
    if (!imageId) throw new Error('Авито не вернул id загруженного изображения');
    return imageId;
  }
  sendImage(chatId, imageId) {
    return this.request('POST', `/messenger/v1/accounts/${this.userId}/chats/${chatId}/messages/image`, { json: { image_id: imageId } });
  }
  markRead(chatId) { return this.request('POST', `/messenger/v1/accounts/${this.userId}/chats/${chatId}/read`); }
  subscribeWebhook(url) { return this.request('POST', '/messenger/v3/webhook', { json: { url } }); }
  unsubscribeWebhook(url) { return this.request('POST', '/messenger/v1/webhook/unsubscribe', { json: { url } }); }
}

export function avitoFor(cabinetId) {
  const cab = db.prepare('SELECT * FROM cabinets WHERE id=?').get(cabinetId);
  if (!cab) throw Object.assign(new Error('Кабинет не найден'), { status: 404 });
  return new Avito(cab);
}
