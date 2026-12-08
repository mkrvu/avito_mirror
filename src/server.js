import express from 'express';
import multer from 'multer';
import crypto from 'node:crypto';
import path from 'node:path';
import { config, ROOT } from './config.js';
import { db } from './db.js';
import { Avito, avitoFor, AvitoError } from './avito.js';
import { buildFeed } from './feed.js';
import { getTree, getSpec, validateAd, hasErrors } from './catalog.js';
import { sseHandler, broadcast, syncCabinet, syncChatMessages, saveMessages, chatView, handleWebhook, startPolling, recountUnread } from './sync.js';

const app = express();
app.set('trust proxy', true);
app.use(express.json({ limit: '2mb' }));

const uploadDir = path.join(config.dataDir, 'uploads');
const upload = multer({
  storage: multer.diskStorage({
    destination: uploadDir,
    filename: (req, file, cb) => cb(null, crypto.randomBytes(12).toString('hex') + (path.extname(file.originalname).toLowerCase().replace(/[^.a-z0-9]/g, '') || '.jpg')),
  }),
  limits: { fileSize: 15 * 1024 * 1024 },
  fileFilter: (req, file, cb) => cb(null, /^image\//.test(file.mimetype)),
});
const memUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 15 * 1024 * 1024 } });

const token = () => crypto.randomBytes(18).toString('base64url');
const baseUrl = (req) => config.publicUrl || `${req.protocol}://${req.get('host')}`;

// ======================= Публичные маршруты (без авторизации) =======================

// XML-фид автозагрузки. Адрес содержит секретный токен — его знает только Авито.
app.get('/feeds/:token.xml', (req, res) => {
  const cab = db.prepare('SELECT * FROM cabinets WHERE feed_token=?').get(req.params.token);
  if (!cab) return res.status(404).send('Not found');
  res.type('application/xml').send(buildFeed(cab));
});

// Фото для объявлений — Авито скачивает их по ссылкам из фида.
app.use('/uploads', express.static(uploadDir, { maxAge: '30d', index: false }));

// Вебхук мессенджера Авито.
app.post('/webhook/avito/:token', async (req, res) => {
  res.json({ ok: true }); // Авито ждёт быстрый 200, обработку делаем после
  const cab = db.prepare('SELECT * FROM cabinets WHERE webhook_token=?').get(req.params.token);
  if (!cab) return;
  try { await handleWebhook(cab, req.body); }
  catch (e) { console.warn('[webhook]', e.message); }
});

// ======================= Авторизация =======================
const sign = (v) => crypto.createHmac('sha256', config.sessionSecret).update(v).digest('base64url');
function readSession(req) {
  const m = (req.headers.cookie || '').match(/(?:^|;\s*)hub_session=([^;]+)/);
  if (!m) return false;
  const [exp, sig] = decodeURIComponent(m[1]).split('.');
  if (!exp || !sig || Number(exp) < Date.now()) return false;
  const good = sign(exp);
  return sig.length === good.length && crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(good));
}
function authed(req) { return !config.appPassword || readSession(req); }

app.post('/api/login', (req, res) => {
  const pass = String(req.body?.password || '');
  const ok = config.appPassword && pass.length === config.appPassword.length &&
    crypto.timingSafeEqual(Buffer.from(pass), Buffer.from(config.appPassword));
  if (!ok) return res.status(401).json({ error: 'Неверный пароль' });
  const exp = String(Date.now() + 30 * 24 * 3600 * 1000);
  res.setHeader('Set-Cookie', `hub_session=${encodeURIComponent(exp + '.' + sign(exp))}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${30 * 24 * 3600}${req.secure ? '; Secure' : ''}`);
  res.json({ ok: true });
});
app.post('/api/logout', (req, res) => {
  res.setHeader('Set-Cookie', 'hub_session=; Path=/; HttpOnly; Max-Age=0');
  res.json({ ok: true });
});
app.get('/api/me', (req, res) => res.json({ authed: authed(req), passwordRequired: !!config.appPassword, publicUrl: config.publicUrl }));

app.use('/api', (req, res, next) => (authed(req) ? next() : res.status(401).json({ error: 'Требуется вход' })));

// ======================= Кабинеты =======================
const cabinetPublic = (c) => {
  if (!c) return c;
  const { client_secret, access_token, feed_token, webhook_token, ...rest } = c;
  return {
    ...rest,
    has_secret: !!client_secret,
    connected: !!c.avito_user_id,
    feed_url: `${config.publicUrl || ''}/feeds/${feed_token}.xml`,
    unread: db.prepare('SELECT COALESCE(SUM(unread),0) n FROM chats WHERE cabinet_id=?').get(c.id).n,
    unread_chats: db.prepare('SELECT COUNT(*) n FROM chats WHERE cabinet_id=? AND unread>0').get(c.id).n,
  };
};
const getCab = (id) => {
  const c = db.prepare('SELECT * FROM cabinets WHERE id=?').get(id);
  if (!c) throw Object.assign(new Error('Кабинет не найден'), { status: 404 });
  return c;
};

app.get('/api/cabinets', (req, res) => {
  res.json(db.prepare('SELECT * FROM cabinets ORDER BY sort, id').all().map(cabinetPublic));
});

app.post('/api/cabinets', (req, res) => {
  const b = req.body || {};
  if (!b.name?.trim()) return res.status(400).json({ error: 'Укажите название кабинета' });
  const r = db.prepare('INSERT INTO cabinets (name,color,client_id,client_secret,contact_phone,default_address,feed_token,webhook_token) VALUES (?,?,?,?,?,?,?,?)')
    .run(b.name.trim(), b.color || '#3b82f6', (b.client_id || '').trim(), (b.client_secret || '').trim(), b.contact_phone || '', b.default_address || '', token(), token());
  res.json(cabinetPublic(getCab(r.lastInsertRowid)));
});

app.put('/api/cabinets/:id', (req, res) => {
  const c = getCab(req.params.id);
  const b = req.body || {};
  const credsChanged = (b.client_id !== undefined && b.client_id.trim() !== c.client_id) || (b.client_secret && b.client_secret.trim() !== c.client_secret);
  db.prepare(`UPDATE cabinets SET name=?, color=?, client_id=?, client_secret=?, contact_phone=?, default_address=?, sort=?
    ${credsChanged ? ', access_token=NULL, token_expires_at=NULL, avito_user_id=NULL' : ''} WHERE id=?`).run(
    b.name?.trim() || c.name, b.color || c.color,
    b.client_id !== undefined ? b.client_id.trim() : c.client_id,
    b.client_secret ? b.client_secret.trim() : c.client_secret,
    b.contact_phone ?? c.contact_phone, b.default_address ?? c.default_address, b.sort ?? c.sort, c.id);
  if (b.contact_phone !== undefined || b.default_address !== undefined) db.prepare('UPDATE cabinets SET feed_dirty=1 WHERE id=?').run(c.id);
  res.json(cabinetPublic(getCab(c.id)));
});

app.delete('/api/cabinets/:id', async (req, res) => {
  const c = getCab(req.params.id);
  if (c.webhook_url && c.avito_user_id) { try { await new Avito(c).unsubscribeWebhook(c.webhook_url); } catch {} }
  db.prepare('DELETE FROM cabinets WHERE id=?').run(c.id);
  res.json({ ok: true });
});

// Проверить ключи, узнать id аккаунта, подписаться на вебхук и загрузить чаты.
app.post('/api/cabinets/:id/connect', async (req, res) => {
  const c = getCab(req.params.id);
  const api = new Avito(c);
  await api.token(true);
  const me = await api.self();
  db.prepare('UPDATE cabinets SET avito_user_id=?, avito_name=?, last_error=NULL WHERE id=?').run(me.id, me.name || me.email || String(me.id), c.id);
  const cab = getCab(c.id);
  const result = { account: { id: me.id, name: me.name, email: me.email, phone: me.phone }, webhook: null };
  const base = baseUrl(req);
  if (/^https:\/\//.test(base)) {
    const url = `${base}/webhook/avito/${cab.webhook_token}`;
    try {
      await new Avito(cab).subscribeWebhook(url);
      db.prepare('UPDATE cabinets SET webhook_url=? WHERE id=?').run(url, c.id);
      result.webhook = 'подключён';
    } catch (e) { result.webhook = 'ошибка: ' + e.message; }
  } else {
    result.webhook = 'не подключён: нужен PUBLIC_URL с https, сообщения будут приходить опросом';
  }
  syncCabinet(getCab(c.id), { initial: true }).then(() => broadcast('cabinets', {})).catch((e) => console.warn('[initial sync]', e.message));
  res.json({ ...result, cabinet: cabinetPublic(getCab(c.id)) });
});

app.post('/api/cabinets/:id/webhook', async (req, res) => {
  const c = getCab(req.params.id);
  const url = `${baseUrl(req)}/webhook/avito/${c.webhook_token}`;
  if (!url.startsWith('https://')) return res.status(400).json({ error: 'Для вебхука нужен публичный https-адрес (PUBLIC_URL)' });
  await new Avito(c).subscribeWebhook(url);
  db.prepare('UPDATE cabinets SET webhook_url=? WHERE id=?').run(url, c.id);
  res.json({ ok: true, url });
});
app.delete('/api/cabinets/:id/webhook', async (req, res) => {
  const c = getCab(req.params.id);
  if (c.webhook_url) await new Avito(c).unsubscribeWebhook(c.webhook_url);
  db.prepare('UPDATE cabinets SET webhook_url=NULL WHERE id=?').run(c.id);
  res.json({ ok: true });
});

// ======================= Чаты =======================
app.get('/api/chats', (req, res) => {
  const where = [];
  const params = [];
  if (req.query.cabinet && req.query.cabinet !== 'all') { where.push('ch.cabinet_id=?'); params.push(Number(req.query.cabinet)); }
  if (req.query.unread === '1') where.push('ch.unread>0');
  if (req.query.q) {
    where.push('(ch.user_name LIKE ? OR ch.item_title LIKE ? OR ch.last_message_text LIKE ?)');
    const q = `%${req.query.q}%`; params.push(q, q, q);
  }
  const limit = Math.min(Number(req.query.limit) || 200, 500);
  const offset = Number(req.query.offset) || 0;
  res.json(db.prepare(`SELECT ch.*, c.name cabinet_name, c.color cabinet_color FROM chats ch JOIN cabinets c ON c.id=ch.cabinet_id
    ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY ch.last_message_at DESC LIMIT ? OFFSET ?`).all(...params, limit, offset));
});

app.get('/api/chats/:cab/:chat/messages', async (req, res) => {
  const cab = getCab(req.params.cab);
  let warning = null;
  if (req.query.refresh !== '0') {
    try { await syncChatMessages(cab, req.params.chat); } catch (e) { warning = e.message; }
  }
  const messages = db.prepare('SELECT * FROM messages WHERE cabinet_id=? AND chat_id=? ORDER BY created, rowid').all(cab.id, req.params.chat);
  res.json({ chat: chatView(cab.id, req.params.chat), messages, warning });
});

function afterSend(cab, chatId, sent) {
  const [m] = saveMessages(cab, chatId, [{ direction: 'out', author_id: cab.avito_user_id, created: Math.floor(Date.now() / 1000), ...sent }]);
  if (m) {
    db.prepare("UPDATE chats SET last_message_id=?, last_message_text=?, last_message_at=?, last_message_dir='out' WHERE cabinet_id=? AND id=?")
      .run(m.id, m.text || '📷 Фото', m.created, cab.id, chatId);
    broadcast('message', { message: m, chat: chatView(cab.id, chatId) });
  }
  return m;
}

app.post('/api/chats/:cab/:chat/messages', async (req, res) => {
  const cab = getCab(req.params.cab);
  const text = String(req.body?.text || '').trim();
  if (!text) return res.status(400).json({ error: 'Пустое сообщение' });
  const sent = await new Avito(cab).sendText(req.params.chat, text);
  res.json(afterSend(cab, req.params.chat, sent || { id: 'local-' + Date.now(), content: { text } }));
});

app.post('/api/chats/:cab/:chat/image', memUpload.single('image'), async (req, res) => {
  const cab = getCab(req.params.cab);
  if (!req.file) return res.status(400).json({ error: 'Нет файла' });
  const api = new Avito(cab);
  const imageId = await api.uploadImage(req.file.buffer, req.file.originalname, req.file.mimetype);
  const sent = await api.sendImage(req.params.chat, imageId);
  res.json(afterSend(cab, req.params.chat, sent || { id: 'local-' + Date.now(), type: 'image', content: { text: '📷 Фото' } }));
});

app.post('/api/chats/:cab/:chat/read', async (req, res) => {
  const cab = getCab(req.params.cab);
  db.prepare('UPDATE messages SET is_read=1 WHERE cabinet_id=? AND chat_id=?').run(cab.id, req.params.chat);
  recountUnread(cab.id, req.params.chat);
  broadcast('chat', chatView(cab.id, req.params.chat));
  try { await new Avito(cab).markRead(req.params.chat); } catch (e) { return res.json({ ok: true, warning: e.message }); }
  res.json({ ok: true });
});

app.post('/api/sync', async (req, res) => {
  const ids = req.body?.cabinet && req.body.cabinet !== 'all' ? [Number(req.body.cabinet)] : db.prepare('SELECT id FROM cabinets WHERE avito_user_id IS NOT NULL').all().map((r) => r.id);
  const errors = {};
  for (const id of ids) {
    try { await syncCabinet(getCab(id)); } catch (e) { errors[id] = e.message; db.prepare('UPDATE cabinets SET last_error=? WHERE id=?').run(e.message, id); }
  }
  res.json({ ok: true, errors });
});

// ======================= Шаблоны быстрых ответов =======================
app.get('/api/templates', (req, res) => {
  const cab = req.query.cabinet && req.query.cabinet !== 'all' ? Number(req.query.cabinet) : null;
  res.json(db.prepare('SELECT * FROM templates WHERE cabinet_id IS NULL OR cabinet_id=? ORDER BY cabinet_id IS NULL, id').all(cab));
});
app.post('/api/templates', (req, res) => {
  const text = String(req.body?.text || '').trim();
  if (!text) return res.status(400).json({ error: 'Пустой шаблон' });
  const r = db.prepare('INSERT INTO templates (cabinet_id,text) VALUES (?,?)').run(req.body.cabinet_id || null, text);
  res.json(db.prepare('SELECT * FROM templates WHERE id=?').get(r.lastInsertRowid));
});
app.delete('/api/templates/:id', (req, res) => { db.prepare('DELETE FROM templates WHERE id=?').run(req.params.id); res.json({ ok: true }); });

// ======================= Объявления на Авито (прямое API) =======================
app.get('/api/cabinets/:id/avito-items', async (req, res) => {
  const api = avitoFor(req.params.id);
  const r = await api.listItems({ page: Number(req.query.page) || 1, perPage: 50, status: req.query.status || undefined });
  const managed = new Map(db.prepare('SELECT avito_id, id FROM ads WHERE cabinet_id=? AND avito_id IS NOT NULL').all(req.params.id).map((a) => [a.avito_id, a.id]));
  res.json({ items: (r?.resources || []).map((it) => ({ ...it, managed_ad_id: managed.get(it.id) || null })), meta: r?.meta || {} });
});

app.post('/api/cabinets/:id/avito-items/:itemId/price', async (req, res) => {
  const price = Number(req.body?.price);
  if (!Number.isFinite(price) || price < 0) return res.status(400).json({ error: 'Некорректная цена' });
  await avitoFor(req.params.id).updatePrice(req.params.itemId, price);
  // Если объявление ведётся через фид — обновляем цену и там, иначе автозагрузка вернёт старую.
  db.prepare('UPDATE ads SET price=?, updated_at=unixepoch() WHERE cabinet_id=? AND avito_id=?').run(price, req.params.id, req.params.itemId);
  res.json({ ok: true });
});

// «Взять под управление»: создаём запись в фиде с AvitoId существующего объявления.
app.post('/api/cabinets/:id/avito-items/:itemId/import', async (req, res) => {
  const cab = getCab(req.params.id);
  const itemId = Number(req.params.itemId);
  const exists = db.prepare('SELECT id FROM ads WHERE cabinet_id=? AND avito_id=?').get(cab.id, itemId);
  if (exists) return res.json(adOut(db.prepare('SELECT * FROM ads WHERE id=?').get(exists.id)));
  const it = req.body || {};
  const r = db.prepare('INSERT INTO ads (cabinet_id,ext_id,avito_id,category,title,price,address) VALUES (?,?,?,?,?,?,?)')
    .run(cab.id, `hub-${cab.id}-${itemId}`, itemId, it.category?.name || '', it.title || '', it.price ?? null, it.address || '');
  const row = db.prepare('SELECT * FROM ads WHERE id=?').get(r.lastInsertRowid);
  db.prepare('UPDATE ads SET problems=? WHERE id=?').run(JSON.stringify(validateAd(row, null, cab)), row.id);
  res.json(adOut(db.prepare('SELECT * FROM ads WHERE id=?').get(row.id)));
});

// ======================= Справочник категорий =======================
app.get('/api/catalog/tree', async (req, res) => res.json(await getTree(Number(req.query.cabinet) || null)));
app.get('/api/catalog/spec', async (req, res) => {
  const spec = await getSpec(String(req.query.slug || ''), Number(req.query.cabinet) || null);
  if (!spec) return res.status(404).json({ error: 'Категория не найдена в справочнике' });
  res.json(spec);
});

// ======================= Объявления через Автозагрузку =======================
const adOut = (a) => a && ({ ...a, images: JSON.parse(a.images || '[]'), extra: JSON.parse(a.extra || '{}'), problems: JSON.parse(a.problems || '[]') });
const markDirty = (cabId) => { db.prepare('UPDATE cabinets SET feed_dirty=1 WHERE id=?').run(cabId); broadcast('cabinets', {}); };

async function adFields(b, cab) {
  const price = b.price === '' || b.price === null || b.price === undefined ? null : Math.round(Number(String(b.price).replace(',', '.')));
  if (price !== null && !Number.isFinite(price)) throw Object.assign(new Error('Некорректная цена'), { status: 400 });
  const slug = b.category_slug ? String(b.category_slug) : null;
  const spec = slug ? await getSpec(slug, cab.id) : null;
  const extra = {};
  for (const [k, v] of Object.entries(b.extra || {})) if (k.trim() && String(v).trim()) extra[k.trim()] = String(v).trim();
  // Поля, которые задаёт сама категория (Category, OperationType...), берутся из справочника.
  Object.assign(extra, spec?.fixed || {});
  const category = extra.Category || String(b.category || '').trim();
  delete extra.Category;
  const f = {
    category_slug: slug,
    category,
    title: String(b.title || '').trim(),
    description: String(b.description || ''),
    price: spec?.base?.price === false ? null : price,
    address: String(b.address || '').trim(),
    contact_phone: String(b.contact_phone || '').trim(),
    images: JSON.stringify((b.images || []).filter(Boolean).slice(0, 40)),
    extra: JSON.stringify(extra),
    extra_xml: String(b.extra_xml || ''),
    avito_id: b.avito_id ? Number(b.avito_id) : null,
  };
  f.problems = JSON.stringify(validateAd(f, spec, cab));
  return f;
}

// Перепроверить все объявления кабинета (справочник или адрес по умолчанию могли измениться).
async function revalidateCabinet(cab) {
  for (const a of db.prepare("SELECT * FROM ads WHERE cabinet_id=? AND status='active'").all(cab.id)) {
    const spec = a.category_slug ? await getSpec(a.category_slug, cab.id) : null;
    db.prepare('UPDATE ads SET problems=? WHERE id=?').run(JSON.stringify(validateAd(a, spec, cab)), a.id);
  }
}

function feedSummary(cabId) {
  const ads = db.prepare("SELECT * FROM ads WHERE cabinet_id=? AND status='active'").all(cabId).map(adOut);
  const bad = (a) => hasErrors(a.problems);
  return {
    in_feed: ads.filter((a) => a.avito_id || !bad(a)).length,
    drafts: ads.filter((a) => !a.avito_id && bad(a)).map((a) => ({ id: a.id, title: a.title })),
    published_with_errors: ads.filter((a) => a.avito_id && bad(a)).map((a) => ({ id: a.id, title: a.title })),
  };
}

app.get('/api/cabinets/:id/ads', (req, res) => {
  res.json(db.prepare("SELECT * FROM ads WHERE cabinet_id=? ORDER BY status='removed', updated_at DESC").all(req.params.id).map(adOut));
});

// Проверка без сохранения — для подсветки ошибок в форме.
app.post('/api/cabinets/:id/ads/validate', async (req, res) => {
  const cab = getCab(req.params.id);
  const f = await adFields(req.body || {}, cab);
  res.json({ problems: JSON.parse(f.problems), category: f.category });
});

app.post('/api/cabinets/:id/ads', async (req, res) => {
  const cab = getCab(req.params.id);
  const f = await adFields(req.body || {}, cab);
  if (!f.title) return res.status(400).json({ error: 'Укажите заголовок' });
  const r = db.prepare(`INSERT INTO ads (cabinet_id,ext_id,avito_id,category_slug,category,title,description,price,address,contact_phone,images,extra,extra_xml,problems)
    VALUES (@cabinet_id,@ext_id,@avito_id,@category_slug,@category,@title,@description,@price,@address,@contact_phone,@images,@extra,@extra_xml,@problems)`)
    .run({ ...f, cabinet_id: cab.id, ext_id: `hub-${cab.id}-${crypto.randomBytes(5).toString('hex')}` });
  markDirty(cab.id);
  res.json(adOut(db.prepare('SELECT * FROM ads WHERE id=?').get(r.lastInsertRowid)));
});

app.put('/api/ads/:id', async (req, res) => {
  const ad = db.prepare('SELECT * FROM ads WHERE id=?').get(req.params.id);
  if (!ad) return res.status(404).json({ error: 'Объявление не найдено' });
  const f = await adFields(req.body || {}, getCab(ad.cabinet_id));
  if (!f.title) return res.status(400).json({ error: 'Укажите заголовок' });
  db.prepare(`UPDATE ads SET avito_id=COALESCE(@avito_id,avito_id), category_slug=@category_slug, category=@category, title=@title, description=@description, price=@price,
    address=@address, contact_phone=@contact_phone, images=@images, extra=@extra, extra_xml=@extra_xml, problems=@problems, updated_at=unixepoch() WHERE id=@id`).run({ ...f, id: ad.id });
  markDirty(ad.cabinet_id);
  res.json(adOut(db.prepare('SELECT * FROM ads WHERE id=?').get(ad.id)));
});

// Снять с публикации (убрать из фида). ?hard=1 — удалить запись совсем.
app.delete('/api/ads/:id', (req, res) => {
  const ad = db.prepare('SELECT * FROM ads WHERE id=?').get(req.params.id);
  if (!ad) return res.status(404).json({ error: 'Объявление не найдено' });
  if (req.query.hard === '1' || (!ad.avito_id && ad.status === 'active' && req.query.hard !== '0')) {
    db.prepare('DELETE FROM ads WHERE id=?').run(ad.id);
  } else {
    db.prepare("UPDATE ads SET status='removed', updated_at=unixepoch() WHERE id=?").run(ad.id);
  }
  if (ad.status === 'active') markDirty(ad.cabinet_id);
  res.json({ ok: true });
});

app.post('/api/ads/:id/restore', async (req, res) => {
  const ad = db.prepare('SELECT * FROM ads WHERE id=?').get(req.params.id);
  if (!ad) return res.status(404).json({ error: 'Объявление не найдено' });
  const spec = ad.category_slug ? await getSpec(ad.category_slug, ad.cabinet_id) : null;
  db.prepare("UPDATE ads SET status='active', problems=?, updated_at=unixepoch() WHERE id=?").run(JSON.stringify(validateAd(ad, spec, getCab(ad.cabinet_id))), ad.id);
  markDirty(ad.cabinet_id);
  res.json(adOut(db.prepare('SELECT * FROM ads WHERE id=?').get(ad.id)));
});

app.post('/api/uploads', upload.array('images', 20), (req, res) => {
  res.json({ urls: (req.files || []).map((f) => `${config.publicUrl || ''}/uploads/${f.filename}`) });
});

// Прописать фид сервиса в профиль Автозагрузки аккаунта.
app.post('/api/cabinets/:id/autoload/connect', async (req, res) => {
  const cab = getCab(req.params.id);
  if (!config.publicUrl) return res.status(400).json({ error: 'Задайте PUBLIC_URL — Авито должен иметь доступ к фиду из интернета' });
  const api = new Avito(cab);
  const feedUrl = `${config.publicUrl}/feeds/${cab.feed_token}.xml`;
  const feedName = 'avito-hub';
  let profile = {};
  try { profile = (await api.autoloadProfile()) || {}; } catch (e) { if (e.status !== 404) throw e; }
  const feeds = (profile.feeds_data || []).filter((f) => f.feed_name !== feedName && f.feed_url !== feedUrl);
  feeds.push({ feed_name: feedName, feed_url: feedUrl });
  const body = {
    autoload_enabled: true,
    feeds_data: feeds,
    report_email: profile.report_email || req.body?.report_email || '',
    schedule: profile.schedule?.length ? profile.schedule : [{ rate: 1000, time_slots: [3, 9, 15, 21], weekdays: [0, 1, 2, 3, 4, 5, 6] }],
  };
  if (profile.agreement !== undefined) body.agreement = profile.agreement;
  await api.saveAutoloadProfile(body);
  res.json({ ok: true, feed_url: feedUrl });
});

// Запустить выгрузку фида прямо сейчас.
// Черновики с ошибками в фид не попадают; ответ говорит, что уйдёт на Авито, а что нет.
app.get('/api/cabinets/:id/feed-summary', async (req, res) => {
  const cab = getCab(req.params.id);
  await revalidateCabinet(cab);
  res.json(feedSummary(cab.id));
});

app.post('/api/cabinets/:id/autoload/upload', async (req, res) => {
  const cab = getCab(req.params.id);
  await revalidateCabinet(cab);
  await new Avito(cab).autoloadUpload();
  db.prepare('UPDATE cabinets SET feed_dirty=0 WHERE id=?').run(cab.id);
  broadcast('cabinets', {});
  res.json({ ok: true, ...feedSummary(cab.id) });
});

// Последний отчёт автозагрузки + проставление AvitoId новым объявлениям.
app.get('/api/cabinets/:id/autoload/report', async (req, res) => {
  const cab = getCab(req.params.id);
  const api = new Avito(cab);
  const report = await api.lastReport();
  let items = [];
  const reportId = report?.report_id ?? report?.id;
  if (reportId) {
    try { const r = await api.reportItems(reportId); items = r?.items || []; } catch {}
  }
  const missing = db.prepare("SELECT ext_id FROM ads WHERE cabinet_id=? AND avito_id IS NULL AND status='active'").all(cab.id).map((a) => a.ext_id);
  for (let i = 0; i < missing.length; i += 100) {
    try {
      const r = await api.avitoIdsByAdIds(missing.slice(i, i + 100));
      for (const it of r?.items || []) if (it.avito_id) db.prepare('UPDATE ads SET avito_id=? WHERE ext_id=?').run(it.avito_id, it.ad_id);
    } catch { break; }
  }
  res.json({ report, items });
});

// ======================= SSE и статика =======================
app.get('/api/events', sseHandler);
app.use(express.static(path.join(ROOT, 'public')));

app.use((err, req, res, next) => {
  const status = err.status && err.status < 600 ? (err instanceof AvitoError ? 502 : err.status) : 500;
  if (status >= 500 && !(err instanceof AvitoError)) console.error(err);
  res.status(status).json({ error: err.message || 'Ошибка сервера' });
});

app.listen(config.port, () => {
  console.log(`Avito Hub запущен: http://localhost:${config.port}`);
  if (!config.appPassword) console.warn('ВНИМАНИЕ: APP_PASSWORD не задан — интерфейс открыт без пароля. Не выставляйте его в интернет в таком виде.');
  if (!config.publicUrl) console.warn('PUBLIC_URL не задан: вебхуки и автозагрузка недоступны, сообщения будут приходить опросом.');
  startPolling();
});
