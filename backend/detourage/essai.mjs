// Essai du détourage (lecture seule : rien n'est enregistré dans la base).
//  1. Inventaire : pour chaque photo, la photo d'origine est-elle déjà sur fond transparent ?
//  2. Aperçus de détourage sur un échantillon (pièces claires en priorité).
import fs from 'node:fs';
import sharp from 'sharp';
import { garmentBox } from './cadre.mjs';

const API = process.env.API_URL;
const H = { Authorization: 'Bearer ' + encodeURIComponent(process.env.ADMIN_PASSWORD) };
const OUT = 'detourage/resultats';
fs.mkdirSync(OUT, { recursive: true });

const health = await (await fetch(`${API}/api/health`)).json();
console.log('API version', health.version);
const { articles } = await (await fetch(`${API}/api/admin/articles`, { headers: H })).json();
console.log(articles.length, 'articles');

const inventory = [];
for (const a of articles) {
  for (let pos = 1; pos <= 6; pos++) {
    if (!a[`pic_${pos}`]) continue;
    const orig = a[`original_${pos}`];
    const src = /\.(jpe?g|png|webp)(\?|$)/i.test(orig) ? orig : a[`plain_${pos}`] || a[`pic_${pos}`];
    let opaque = null, w = 0, h = 0, err = '';
    try {
      const buf = Buffer.from(await (await fetch(src)).arrayBuffer());
      const img = sharp(buf);
      const meta = await img.metadata();
      w = meta.width; h = meta.height;
      opaque = meta.hasAlpha ? (await img.stats()).isOpaque : true;
    } catch (e) { err = e.message; }
    inventory.push({ id: a.id, code: a.code, color: a.color, front: a.front, pos, ext: (orig.match(/\.(\w+)(\?|$)/) || [])[1], w, h, transparent: opaque === false, err });
  }
}
fs.writeFileSync(`${OUT}/inventaire.json`, JSON.stringify(inventory, null, 1));
const t = inventory.filter((x) => x.transparent);
console.log(`${inventory.length} photos, déjà transparentes : ${t.length}`);
console.log('front avec transparence :', t.filter((x) => x.front === 'Y').length, '/', inventory.filter((x) => x.front === 'Y').length);

// Échantillon : pièces claires d'abord, puis variées ; photo 1 de chaque pièce, sans les photos déjà transparentes
const LIGHT = ['White', 'Ecru', 'Off-white', 'Cream', 'Beige', 'Light grey', 'Grey', 'Silver'];
const cand = inventory.filter((x) => !x.transparent && !x.err && x.pos === 1);
const light = cand.filter((x) => LIGHT.some((c) => String(x.color || '').toLowerCase().includes(c.toLowerCase())));
const other = cand.filter((x) => !light.includes(x));
const sample = [...light.slice(0, 8), ...other.filter((_, i) => i % Math.max(1, Math.floor(other.length / 6)) === 0).slice(0, 6)];
console.log('Échantillon :', sample.map((x) => `${x.code} (${x.color})`).join(', '));

for (const x of sample) {
  const a = articles.find((y) => y.id === x.id);
  const name = `${String(x.code || x.id).replace(/[^\w-]/g, '_')}-${x.pos}`;
  const t0 = Date.now();
  const r = await fetch(`${API}/api/admin/articles/${x.id}/photos/${x.pos}/cutout?dry=1`, {
    method: 'POST', headers: { ...H, 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'make' }),
  });
  const ms = Date.now() - t0;
  if (!r.ok) { console.log(name, 'ERREUR', r.status, (await r.text()).slice(0, 300)); continue; }
  const cutBuf = Buffer.from(await r.arrayBuffer());
  fs.writeFileSync(`${OUT}/${name}-cut.webp`, cutBuf);
  const box = await garmentBox(cutBuf);
  const r2 = await fetch(`${API}/api/admin/articles/${x.id}/photos/${x.pos}/cutout?dry=1`, {
    method: 'POST', headers: { ...H, 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'trim', box }),
  });
  if (r2.ok) fs.writeFileSync(`${OUT}/${name}-trim.webp`, Buffer.from(await r2.arrayBuffer()));
  else console.log(name, 'RECADRAGE ERREUR', r2.status, (await r2.text()).slice(0, 300));
  fs.writeFileSync(`${OUT}/${name}-plain.webp`, Buffer.from(await (await fetch(a[`plain_${x.pos}`])).arrayBuffer()));
  console.log(name, x.color, 'OK', ms + ' ms');
}

// Planches de comparaison : photo d'origine | sur damier | sur fond sombre | sur le gris du catalogue
const names = [...new Set(fs.readdirSync(OUT).filter((f) => f.endsWith('-cut.webp')).map((f) => f.replace('-cut.webp', '')))];
const W = 315, Hh = 420, T = 15;
const tiles = [];
for (let y = 0; y < Hh; y += T) for (let x = 0; x < W; x += T) if (((x + y) / T) % 2) tiles.push({ input: { create: { width: T, height: T, channels: 3, background: '#d0d0d0' } }, left: x, top: y });
const checker = await sharp({ create: { width: W, height: Hh, channels: 3, background: '#ffffff' } }).composite(tiles).png().toBuffer();
const on = async (bg, cut) => sharp(bg).composite([{ input: cut }]).png().toBuffer();
const flat = (c) => sharp({ create: { width: W, height: Hh, channels: 3, background: c } }).png().toBuffer();
fs.mkdirSync('detourage/planches', { recursive: true });
for (let g = 0; g < names.length; g += 4) {
  const rows = [];
  for (const n of names.slice(g, g + 4)) {
    const plain = await sharp(`${OUT}/${n}-plain.webp`).resize(W, Hh, { fit: 'contain', background: '#ffffff' }).png().toBuffer();
    const cut = await sharp(`${OUT}/${n}-cut.webp`).resize(W, Hh, { fit: 'contain', background: { r: 0, g: 0, b: 0, alpha: 0 } }).png().toBuffer();
    const label = Buffer.from(`<svg width="${W * 4 + 30}" height="30"><text x="5" y="22" font-size="20" font-family="sans-serif">${n}</text></svg>`);
    rows.push(await sharp({ create: { width: W * 4 + 30, height: Hh + 30, channels: 3, background: '#ffffff' } }).composite([
      { input: label, left: 0, top: 0 }, { input: plain, left: 0, top: 30 },
      { input: await on(checker, cut), left: W + 10, top: 30 }, { input: await on(await flat('#2b2b2b'), cut), left: 2 * W + 20, top: 30 },
      { input: await on(await flat('#f5f5f5'), cut), left: 3 * W + 30, top: 30 },
    ]).png().toBuffer());
  }
  await sharp({ create: { width: W * 4 + 30, height: rows.length * (Hh + 40), channels: 3, background: '#ffffff' } })
    .composite(rows.map((r, i) => ({ input: r, left: 0, top: i * (Hh + 40) }))).jpeg({ quality: 82 }).toFile(`detourage/planches/planche-${g / 4}.jpg`);
}
// Planche du recadrage : détourage brut | recadré, dans un cadre 3:4 sur le gris du catalogue
{
  const trims = names.filter((n) => fs.existsSync(`${OUT}/${n}-trim.webp`));
  const cell = async (f) => sharp(await flat('#f5f5f5')).composite([{ input: await sharp(f).resize(W - 20, Hh - 20, { fit: 'contain', background: { r: 0, g: 0, b: 0, alpha: 0 } }).png().toBuffer(), left: 10, top: 10 }]).png().toBuffer();
  const tiles2 = [];
  for (let i = 0; i < trims.length; i++) {
    const n = trims[i];
    const col = (i % 3) * (2 * W + 40), row = Math.floor(i / 3) * (Hh + 40);
    tiles2.push({ input: Buffer.from(`<svg width="${2 * W}" height="30"><text x="5" y="22" font-size="20" font-family="sans-serif">${n}</text></svg>`), left: col, top: row });
    tiles2.push({ input: await cell(`${OUT}/${n}-cut.webp`), left: col, top: row + 30 });
    tiles2.push({ input: await cell(`${OUT}/${n}-trim.webp`), left: col + W + 5, top: row + 30 });
  }
  if (trims.length) await sharp({ create: { width: 3 * (2 * W + 40), height: Math.ceil(trims.length / 3) * (Hh + 40), channels: 3, background: '#ffffff' } })
    .composite(tiles2).jpeg({ quality: 80 }).toFile('detourage/planches/recadrage.jpg');
}
fs.copyFileSync(`${OUT}/inventaire.json`, 'detourage/planches/inventaire.json');
console.log('Planches :', fs.readdirSync('detourage/planches').join(', '));
