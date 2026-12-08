// Синхронизация чатов: вебхуки Авито + периодический опрос как подстраховка.
// Новые сообщения рассылаются в браузер через Server-Sent Events.
import { db, tx } from './db.js';
import { Avito, avitoFor } from './avito.js';
import { config } from './config.js';

// ---------- SSE ----------
const clients = new Set();
export function sseHandler(req, res) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
  res.write('retry: 3000\n\n');
  clients.add(res);
  const ping = setInterval(() => res.write(': ping\n\n'), 25000);
  req.on('close', () => { clearInterval(ping); clients.delete(res); });
}
export function broadcast(event, data) {
  const msg = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const c of clients) c.write(msg);
}

// ---------- Нормализация ответов Авито ----------
const toSec = (t) => (t > 1e12 ? Math.floor(t / 1000) : t) || Math.floor(Date.now() / 1000);

function pickImage(images) {
  if (!images) return null;
  const main = images.main || images;
  if (typeof main === 'string') return main;
  const vals = Object.values(main || {});
  return vals.find((v) => typeof v === 'string') || null;
}

function bestSize(sizes) {
  if (!sizes) return null;
  const entries = Object.entries(sizes);
  if (!entries.length) return null;
  entries.sort((a, b) => parseInt(b[0]) - parseInt(a[0]));
  return entries[0][1];
}

export function normalizeMessage(m) {
  const c = m.content || {};
  let text = c.text ?? null;
  let imageUrl = null;
  if (c.image) imageUrl = bestSize(c.image.sizes) || null;
  if (!text && c.link) text = c.link.text || c.link.url;
  if (!text && c.item) text = `Объявление: ${c.item.title || ''} ${c.item.item_url || ''}`.trim();
  if (!text && c.location) text = `📍 ${c.location.text || c.location.title || 'Геолокация'}`;
  if (!text && c.call) text = `📞 Звонок (${c.call.status || ''})`;
  if (!text && c.voice) text = '🎤 Голосовое сообщение (прослушать можно в приложении Авито)';
  if (!text && c.file) text = `📎 Файл: ${c.file.name || ''}`;
  if (!text && !imageUrl && c.flow_id) text = '[служебное сообщение]';
  return {
    id: String(m.id),
    author_id: m.author_id ?? null,
    direction: m.direction || null,
    type: m.type || (imageUrl ? 'image' : 'text'),
    text,
    image_url: imageUrl,
    created: toSec(m.created),
    is_read: m.is_read || m.read ? 1 : 0,
  };
}

function chatRow(cabinet, ch) {
  const item = ch.context?.type === 'item' ? ch.context.value || {} : {};
  const other = (ch.users || []).find((u) => u.id !== cabinet.avito_user_id) || {};
  const lm = ch.last_message ? normalizeMessage(ch.last_message) : null;
  if (lm && !lm.direction && lm.author_id) lm.direction = lm.author_id === cabinet.avito_user_id ? 'out' : 'in';
  return {
    cabinet_id: cabinet.id,
    id: String(ch.id),
    item_id: item.id ?? null,
    item_title: item.title ?? null,
    item_url: item.url ?? null,
    item_image: pickImage(item.images),
    item_price: item.price_string ?? null,
    user_id: other.id ?? null,
    user_name: other.name ?? null,
    user_avatar: other.public_user_profile?.avatar?.default ?? other.public_user_profile?.avatar?.images?.['64x64'] ?? null,
    last_message_id: lm?.id ?? null,
    last_message_text: lm ? (lm.text || (lm.image_url ? '📷 Фото' : '')) : null,
    last_message_at: lm?.created ?? toSec(ch.updated || ch.created),
    last_message_dir: lm?.direction ?? null,
  };
}

const upsertChat = db.prepare(`
INSERT INTO chats (cabinet_id,id,item_id,item_title,item_url,item_image,item_price,user_id,user_name,user_avatar,last_message_id,last_message_text,last_message_at,last_message_dir)
VALUES (@cabinet_id,@id,@item_id,@item_title,@item_url,@item_image,@item_price,@user_id,@user_name,@user_avatar,@last_message_id,@last_message_text,@last_message_at,@last_message_dir)
ON CONFLICT(cabinet_id,id) DO UPDATE SET
  item_id=COALESCE(excluded.item_id,item_id), item_title=COALESCE(excluded.item_title,item_title),
  item_url=COALESCE(excluded.item_url,item_url), item_image=COALESCE(excluded.item_image,item_image),
  item_price=COALESCE(excluded.item_price,item_price), user_id=COALESCE(excluded.user_id,user_id),
  user_name=COALESCE(excluded.user_name,user_name), user_avatar=COALESCE(excluded.user_avatar,user_avatar),
  last_message_id=COALESCE(excluded.last_message_id,last_message_id),
  last_message_text=COALESCE(excluded.last_message_text,last_message_text),
  last_message_at=MAX(COALESCE(excluded.last_message_at,0),COALESCE(last_message_at,0)),
  last_message_dir=COALESCE(excluded.last_message_dir,last_message_dir)`);

const insertMessage = db.prepare(`
INSERT INTO messages (cabinet_id,chat_id,id,author_id,direction,type,text,image_url,created,is_read)
VALUES (@cabinet_id,@chat_id,@id,@author_id,@direction,@type,@text,@image_url,@created,@is_read)
ON CONFLICT(cabinet_id,chat_id,id) DO UPDATE SET is_read=MAX(is_read,excluded.is_read), text=COALESCE(excluded.text,text), image_url=COALESCE(excluded.image_url,image_url)`);

const countUnread = db.prepare("SELECT COUNT(*) n FROM messages WHERE cabinet_id=? AND chat_id=? AND direction='in' AND is_read=0");
const setUnread = db.prepare('UPDATE chats SET unread=? WHERE cabinet_id=? AND id=?');

function recountUnread(cabinetId, chatId) {
  const n = countUnread.get(cabinetId, chatId).n;
  setUnread.run(n, cabinetId, chatId);
  return n;
}

export function saveMessages(cabinet, chatId, list) {
  const fresh = [];
  tx(() => {
    for (const raw of list) {
      const m = { ...normalizeMessage(raw), cabinet_id: cabinet.id, chat_id: chatId };
      if (!m.direction && m.author_id) m.direction = m.author_id === cabinet.avito_user_id ? 'out' : 'in';
      if (m.author_id === 0) m.type = 'system';
      if (m.direction === 'out') m.is_read = 1;
      const existed = db.prepare('SELECT 1 FROM messages WHERE cabinet_id=? AND chat_id=? AND id=?').get(cabinet.id, chatId, m.id);
      insertMessage.run(m);
      if (!existed) fresh.push(m);
    }
  })();
  recountUnread(cabinet.id, chatId);
  return fresh;
}

export function chatView(cabinetId, chatId) {
  return db.prepare(`SELECT ch.*, c.name cabinet_name, c.color cabinet_color FROM chats ch JOIN cabinets c ON c.id=ch.cabinet_id WHERE ch.cabinet_id=? AND ch.id=?`).get(cabinetId, chatId);
}

// Подтянуть переписку одного чата (последние 100 сообщений).
export async function syncChatMessages(cabinet, chatId) {
  const api = new Avito(cabinet);
  const list = await api.messages(chatId, { limit: 100 });
  const fresh = saveMessages(cabinet, chatId, list);
  const last = list.reduce((a, m) => (!a || toSec(m.created) > toSec(a.created) ? m : a), null);
  if (last) {
    const lm = normalizeMessage(last);
    db.prepare('UPDATE chats SET synced_message_id=?, last_message_id=?, last_message_text=?, last_message_at=MAX(COALESCE(last_message_at,0),?), last_message_dir=COALESCE(?,last_message_dir) WHERE cabinet_id=? AND id=?')
      .run(lm.id, lm.id, lm.text || (lm.image_url ? '📷 Фото' : ''), lm.created, lm.direction, cabinet.id, chatId);
  }
  return fresh;
}

// Полная сверка списка чатов кабинета.
export async function syncCabinet(cabinet, { initial = false } = {}) {
  if (!cabinet.avito_user_id || !cabinet.client_id) return;
  const api = new Avito(cabinet);
  const pages = initial ? 3 : 1; // при первом подключении берём до 300 чатов
  const changed = [];
  for (let p = 0; p < pages; p++) {
    const r = await api.chats({ limit: 100, offset: p * 100 });
    const list = r?.chats || [];
    for (const ch of list) {
      const row = chatRow(cabinet, ch);
      const prev = db.prepare('SELECT synced_message_id FROM chats WHERE cabinet_id=? AND id=?').get(cabinet.id, row.id);
      upsertChat.run(row);
      if (row.last_message_id && prev?.synced_message_id !== row.last_message_id) changed.push(row.id);
    }
    if (list.length < 100) break;
  }
  // При первом подключении не качаем историю всех чатов — только последние 20, остальное по клику.
  const toLoad = initial ? changed.slice(0, 20) : changed;
  for (const chatId of toLoad) {
    try {
      const fresh = await syncChatMessages(cabinet, chatId);
      if (!initial) for (const m of fresh) notifyMessage(cabinet, chatId, m);
      else broadcast('chat', chatView(cabinet.id, chatId));
    } catch (e) {
      console.warn(`[sync] кабинет ${cabinet.id}, чат ${chatId}:`, e.message);
    }
  }
  if (cabinet.last_error) db.prepare('UPDATE cabinets SET last_error=NULL WHERE id=?').run(cabinet.id);
}

function notifyMessage(cabinet, chatId, m) {
  const chat = chatView(cabinet.id, chatId);
  broadcast('message', { message: m, chat });
}

// Обработка вебхука мессенджера v3.
export async function handleWebhook(cabinet, body) {
  const v = body?.payload?.value;
  if (body?.payload?.type !== 'message' || !v?.chat_id) return;
  const chatId = String(v.chat_id);
  const known = db.prepare('SELECT 1 FROM chats WHERE cabinet_id=? AND id=?').get(cabinet.id, chatId);
  if (!known) {
    try { upsertChat.run(chatRow(cabinet, await new Avito(cabinet).chat(chatId))); }
    catch (e) { upsertChat.run(chatRow(cabinet, { id: chatId, context: v.item_id ? { type: 'item', value: { id: v.item_id } } : null })); }
  }
  const raw = { id: v.id, author_id: v.author_id, created: v.created, type: v.type, content: v.content };
  const fresh = saveMessages(cabinet, chatId, [raw]);
  const m = fresh[0];
  if (m) {
    db.prepare('UPDATE chats SET last_message_id=?, last_message_text=?, last_message_at=MAX(COALESCE(last_message_at,0),?), last_message_dir=? WHERE cabinet_id=? AND id=?')
      .run(m.id, m.text || (m.image_url ? '📷 Фото' : ''), m.created, m.direction, cabinet.id, chatId);
    notifyMessage(cabinet, chatId, m);
  }
}

// ---------- Планировщик опроса ----------
const lastPoll = new Map();
let running = false;
export function startPolling() {
  setInterval(async () => {
    if (running) return;
    running = true;
    try {
      const cabs = db.prepare('SELECT * FROM cabinets WHERE avito_user_id IS NOT NULL').all();
      for (const cab of cabs) {
        const every = (cab.webhook_url ? config.pollIntervalWithWebhook : config.pollInterval) * 1000;
        if (Date.now() - (lastPoll.get(cab.id) || 0) < every) continue;
        lastPoll.set(cab.id, Date.now());
        try { await syncCabinet(cab); }
        catch (e) {
          console.warn(`[poll] кабинет ${cab.id}:`, e.message);
          db.prepare('UPDATE cabinets SET last_error=? WHERE id=?').run(e.message, cab.id);
          broadcast('cabinet-error', { id: cab.id, error: e.message });
        }
      }
    } finally { running = false; }
  }, 5000);
}

export { avitoFor, recountUnread };
