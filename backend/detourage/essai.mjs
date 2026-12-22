// Essai du détourage (lecture seule : rien n'est enregistré dans la base).
//  1. Inventaire : pour chaque photo, la photo d'origine est-elle déjà sur fond transparent ?
//  2. Aperçus de détourage sur un échantillon (pièces claires en priorité).
import fs from 'node:fs';
import sharp from 'sharp';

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
  fs.writeFileSync(`${OUT}/${name}-cut.webp`, Buffer.from(await r.arrayBuffer()));
  fs.writeFileSync(`${OUT}/${name}-plain.webp`, Buffer.from(await (await fetch(a[`plain_${x.pos}`])).arrayBuffer()));
  console.log(name, x.color, 'OK', ms + ' ms');
}
