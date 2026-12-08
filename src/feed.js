// Генерация XML-фида для Автозагрузки Авито.
// Формат: https://autoload.avito.ru/format/ — у каждой категории свой набор обязательных полей,
// поэтому общие поля задаются отдельно, а категорийные — в «дополнительных полях» объявления.
import { db } from './db.js';

const esc = (s) => String(s ?? '').replace(/[<>&"']/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&apos;' }[c]));
const cdata = (s) => `<![CDATA[${String(s ?? '').replaceAll(']]>', ']]]]><![CDATA[>')}]]>`;
const TAG_RE = /^[A-Za-z_][A-Za-z0-9_.-]*$/;

export function adToXml(ad, cabinet) {
  const images = JSON.parse(ad.images || '[]');
  const extra = JSON.parse(ad.extra || '{}');
  const lines = ['  <Ad>', `    <Id>${esc(ad.ext_id)}</Id>`];
  if (ad.avito_id) lines.push(`    <AvitoId>${esc(ad.avito_id)}</AvitoId>`);
  if (ad.category) lines.push(`    <Category>${esc(ad.category)}</Category>`);
  lines.push(`    <Title>${esc(ad.title)}</Title>`);
  lines.push(`    <Description>${cdata(ad.description)}</Description>`);
  if (ad.price !== null && ad.price !== undefined && ad.price !== '') lines.push(`    <Price>${esc(ad.price)}</Price>`);
  const address = ad.address || cabinet.default_address;
  if (address) lines.push(`    <Address>${esc(address)}</Address>`);
  const phone = ad.contact_phone || cabinet.contact_phone;
  if (phone) lines.push(`    <ContactPhone>${esc(phone)}</ContactPhone>`);
  if (images.length) {
    lines.push('    <Images>');
    for (const url of images) lines.push(`      <Image url="${esc(url)}"/>`);
    lines.push('    </Images>');
  }
  for (const [k, v] of Object.entries(extra)) {
    if (!TAG_RE.test(k) || v === '' || v === null || v === undefined) continue;
    // Несколько значений через «|» превращаются в <Option>, как требуют поля-списки Авито.
    if (String(v).includes('|')) {
      lines.push(`    <${k}>`);
      for (const opt of String(v).split('|').map((s) => s.trim()).filter(Boolean)) lines.push(`      <Option>${esc(opt)}</Option>`);
      lines.push(`    </${k}>`);
    } else {
      lines.push(`    <${k}>${esc(v)}</${k}>`);
    }
  }
  if (ad.extra_xml?.trim()) lines.push(ad.extra_xml.trim().split('\n').map((l) => '    ' + l).join('\n'));
  lines.push('  </Ad>');
  return lines.join('\n');
}

export function buildFeed(cabinet) {
  // Снятые объявления в фид не попадают — Авито снимает с публикации то, чего нет в файле.
  // Черновики (новые объявления с ошибками заполнения) тоже не попадают: Авито их всё равно отклонит.
  // Уже опубликованные (есть AvitoId) остаются в фиде даже с ошибками — иначе Авито снимет их с публикации.
  const ads = db.prepare("SELECT * FROM ads WHERE cabinet_id=? AND status='active' ORDER BY id").all(cabinet.id)
    .filter((a) => a.avito_id || !JSON.parse(a.problems || '[]').some((x) => x.level === 'error'));
  return `<?xml version="1.0" encoding="UTF-8"?>\n<Ads formatVersion="3" target="Avito.ru">\n${ads.map((a) => adToXml(a, cabinet)).join('\n')}\n</Ads>\n`;
}
