// Справочник категорий и полей + проверка объявлений.
//
// Источник 1 — API Автозагрузки Авито (дерево категорий и поля категории). Пути методов и формат ответа
// НЕ ПОДТВЕРЖДЕНЫ на реальном аккаунте: разбор ответа сделан «терпимым» к разным вариантам, а при любой
// ошибке или пустом ответе используется источник 2.
// Источник 2 — встроенный справочник (catalog-builtin.js).
import { db } from './db.js';
import { Avito } from './avito.js';
import { BUILTIN_TREE, BUILTIN_LEAVES } from './catalog-builtin.js';

const CACHE_TTL = 24 * 3600;
// Общие поля объявления — они есть в форме всегда, из полей категории их убираем.
const BASE_TAGS = new Set(['Id', 'AvitoId', 'Title', 'Description', 'Price', 'Address', 'Images', 'ContactPhone',
  'DateBegin', 'DateEnd', 'ListingFee', 'AdStatus', 'ManagerName', 'ContactMethod', 'VideoURL', 'AllowEmail', 'EMail', 'CompanyName']);

export const TITLE_MAX = 50;
export const DESCRIPTION_MAX = 7500;

// ---------- кеш ----------
function cacheGet(key) {
  const r = db.prepare('SELECT data, fetched_at FROM catalog_cache WHERE key=?').get(key);
  if (!r || r.fetched_at < Date.now() / 1000 - CACHE_TTL) return null;
  return JSON.parse(r.data);
}
function cachePut(key, data) {
  db.prepare('INSERT INTO catalog_cache (key,data,fetched_at) VALUES (?,?,unixepoch()) ON CONFLICT(key) DO UPDATE SET data=excluded.data, fetched_at=excluded.fetched_at')
    .run(key, JSON.stringify(data));
}

// Любой подключённый кабинет годится для чтения справочника (он общий для всех аккаунтов).
function anyApi(preferId) {
  const cab = (preferId && db.prepare('SELECT * FROM cabinets WHERE id=? AND avito_user_id IS NOT NULL').get(preferId))
    || db.prepare('SELECT * FROM cabinets WHERE avito_user_id IS NOT NULL ORDER BY id LIMIT 1').get();
  return cab ? new Avito(cab) : null;
}

// ---------- разбор ответов API (терпимый к вариантам формата) ----------
const pickArr = (r, ...keys) => (Array.isArray(r) ? r : keys.map((k) => r?.[k]).find(Array.isArray) || []);
const valueOf = (v) => (typeof v === 'string' || typeof v === 'number' ? String(v) : v?.value ?? v?.name ?? v?.title ?? v?.text ?? null);

function normTree(nodes) {
  const out = [];
  for (const n of nodes || []) {
    const name = n.name ?? n.title ?? n.label;
    if (!name) continue;
    const kids = pickArr(n, 'nested', 'children', 'categories', 'nodes', 'items');
    const slug = n.slug ?? n.node_slug ?? n.id;
    if (kids.length) {
      const children = normTree(kids);
      // узел может быть и разделом, и самостоятельной категорией с полями
      if (slug && n.show_fields) children.unshift({ slug: 'api:' + slug, name: name + ' (весь раздел)' });
      out.push({ name, children });
    } else if (slug) {
      out.push({ slug: 'api:' + slug, name });
    }
  }
  return out;
}

function normFields(resp) {
  const list = pickArr(resp, 'fields', 'result', 'data', 'items');
  const fields = [];
  const fixed = {};
  const walk = (arr) => {
    for (const f of arr) {
      const tag = f.tag ?? f.name ?? f.code ?? f.id;
      if (!tag || typeof tag !== 'string') continue;
      const content = pickArr(f, 'content');
      const values = [...pickArr(f, 'values', 'options', 'enum'), ...content.flatMap((c) => pickArr(c, 'values', 'options'))]
        .map(valueOf).filter(Boolean);
      const typeHint = String(f.type ?? f.field_type ?? content[0]?.field_type ?? '');
      const required = !!(f.required || f.is_required || f.mandatory || /required|обязат/i.test(String(f.required_type ?? f.requirement ?? '')));
      const nested = pickArr(f, 'children', 'nested', 'fields');
      if (nested.length && !values.length) { walk(nested); continue; }
      if (BASE_TAGS.has(tag)) continue;
      if (required && values.length === 1) { fixed[tag] = values[0]; continue; }
      fields.push({
        tag,
        label: f.label ?? f.title ?? f.description ?? f.descriptions ?? tag,
        type: values.length ? 'select' : /int|number|float|decimal|numeric/i.test(typeHint) ? 'number' : /text_area|textarea/i.test(typeHint) ? 'textarea' : 'text',
        values: values.length ? [...new Set(values)] : undefined,
        multiple: /checkbox|multi/i.test(typeHint) || undefined,
        required,
        strict: values.length ? true : undefined,
        hint: typeof f.example === 'string' ? 'Пример: ' + f.example : undefined,
      });
    }
  };
  walk(list);
  return { fields, fixed };
}

// ---------- публичное API модуля ----------
const stripTree = (nodes) => nodes.map((n) => (n.children ? { name: n.name, children: stripTree(n.children) } : { slug: n.slug, name: n.name }));

export async function getTree(cabinetId) {
  const cached = cacheGet('tree');
  if (cached) return cached;
  const api = anyApi(cabinetId);
  if (api) {
    try {
      const tree = normTree(pickArr(await api.catalogTree(), 'categories', 'tree', 'nodes', 'result', 'data'));
      if (tree.length) {
        const res = { source: 'avito', tree };
        cachePut('tree', res);
        return res;
      }
    } catch (e) {
      console.warn('[catalog] дерево категорий с Авито недоступно, беру встроенное:', e.message);
    }
  }
  return { source: 'builtin', tree: stripTree(BUILTIN_TREE) };
}

export async function getSpec(slug, cabinetId) {
  if (!slug) return null;
  if (slug.startsWith('api:')) {
    const key = 'fields:' + slug;
    const cached = cacheGet(key);
    if (cached) return cached;
    const api = anyApi(cabinetId);
    if (!api) return { slug, source: 'avito', path: [], fixed: {}, fields: [], unavailable: true };
    try {
      const { fields, fixed } = normFields(await api.catalogFields(slug.slice(4)));
      const spec = { slug, source: 'avito', path: (await pathOf(slug, cabinetId)) || [], fixed, fields };
      cachePut(key, spec);
      return spec;
    } catch (e) {
      console.warn('[catalog] поля категории с Авито недоступны:', e.message);
      return { slug, source: 'avito', path: [], fixed: {}, fields: [], unavailable: true, error: e.message };
    }
  }
  const leaf = BUILTIN_LEAVES.get(slug);
  if (!leaf) return null;
  return { slug, source: 'builtin', path: leaf.path, fixed: leaf.fixed || {}, fields: leaf.fields, base: leaf.base };
}

async function pathOf(slug, cabinetId) {
  const { tree } = await getTree(cabinetId);
  const find = (nodes, path) => {
    for (const n of nodes) {
      if (n.slug === slug) return [...path, n.name];
      if (n.children) { const r = find(n.children, [...path, n.name]); if (r) return r; }
    }
    return null;
  };
  return find(tree, []);
}

// ---------- проверка объявления ----------
// Возвращает список проблем: { tag, label, level: 'error'|'warn', msg }.
// error — Авито точно не примет объявление; warn — стоит проверить.
export function validateAd(ad, spec, cabinet) {
  const p = [];
  const err = (tag, label, msg) => p.push({ tag, label, level: 'error', msg });
  const warn = (tag, label, msg) => p.push({ tag, label, level: 'warn', msg });
  const extra = typeof ad.extra === 'string' ? JSON.parse(ad.extra || '{}') : ad.extra || {};
  const images = typeof ad.images === 'string' ? JSON.parse(ad.images || '[]') : ad.images || [];

  if (!ad.category) err('Category', 'Категория', 'Не выбрана категория');
  if (!ad.title?.trim()) err('Title', 'Заголовок', 'Заполните заголовок');
  else if (ad.title.length > TITLE_MAX) err('Title', 'Заголовок', `Длиннее ${TITLE_MAX} символов`);
  if (!ad.description?.trim()) err('Description', 'Описание', 'Заполните описание');
  else if (ad.description.length > DESCRIPTION_MAX) err('Description', 'Описание', `Длиннее ${DESCRIPTION_MAX} символов`);
  if (!ad.address?.trim() && !cabinet?.default_address) err('Address', 'Адрес', 'Укажите адрес (или адрес по умолчанию в настройках кабинета)');
  const needPrice = spec?.base?.price !== false;
  if (needPrice && (ad.price === null || ad.price === undefined || ad.price === '')) err('Price', 'Цена', 'Укажите цену');
  if (!images.length) warn('Images', 'Фото', 'Нет фото — в большинстве категорий Авито их требует');

  if (spec) {
    if (spec.unavailable) warn('Category', 'Категория', 'Не удалось получить список полей категории с Авито — проверка неполная');
    for (const f of spec.fields || []) {
      const v = String(extra[f.tag] ?? '').trim();
      if (!v) { if (f.required) err(f.tag, f.label, 'Обязательное поле'); continue; }
      if (f.type === 'number' && !/^\d+([.,]\d+)?$/.test(v)) { err(f.tag, f.label, 'Нужно число'); continue; }
      if (f.values?.length) {
        const vals = f.multiple ? v.split('|').map((s) => s.trim()).filter(Boolean) : [v];
        const bad = vals.filter((x) => !f.values.includes(x));
        if (bad.length) {
          if (f.strict) err(f.tag, f.label, `Значения «${bad.join(', ')}» нет в справочнике Авито`);
          else warn(f.tag, f.label, `Значения «${bad.join(', ')}» нет среди подсказок — проверьте написание`);
        }
      }
    }
  }
  return p;
}

export const hasErrors = (problems) => (problems || []).some((x) => x.level === 'error');
