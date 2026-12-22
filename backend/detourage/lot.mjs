// Détourage en lot des photos déjà en ligne.
//  - photo d'origine déjà sur fond transparent → marquée « native » (rien n'est refait)
//  - sinon : détourage + recadrage autour du vêtement → état « auto » (à vérifier dans l'écran Détourage)
// Les photos d'origine ne sont jamais modifiées. Relançable : les photos déjà traitées sont ignorées.
import fs from 'node:fs';
import sharp from 'sharp';
import { garmentBox } from './cadre.mjs';

const API = process.env.API_URL;
const H = { Authorization: 'Bearer ' + encodeURIComponent(process.env.ADMIN_PASSWORD), 'Content-Type': 'application/json' };
const LIMIT = Number(process.env.LIMIT || 0) || Infinity;

// Modes « originale id:pos … » (détourage raté → photo d'origine) et « verifier id:pos … » (retour dans « À vérifier »)
for (const [envName, action] of [['ORIGINALE', 'off'], ['VERIFIER', 'auto']]) {
  if (!process.env[envName]) continue;
  for (const item of process.env[envName].trim().split(/\s+/)) {
    const [id, pos] = item.split(':').map(Number);
    const r = await fetch(`${API}/api/admin/articles/${id}/photos/${pos}/cutout`, { method: 'POST', headers: H, body: JSON.stringify({ action }) });
    console.log(`pièce ${id} photo ${pos} → ${action} : ${r.status}`);
  }
  process.exit(0);
}

const { articles } = await (await fetch(`${API}/api/admin/articles`, { headers: H })).json();
const todo = [];
for (const a of articles) for (let pos = 1; pos <= 6; pos++) if (a[`pic_${pos}`] && !a[`cut_state_${pos}`]) todo.push({ a, pos });
console.log(`${articles.length} pièces, ${todo.length} photos à traiter`);

const cutout = async (id, pos, body) => {
  const r = await fetch(`${API}/api/admin/articles/${id}/photos/${pos}/cutout`, { method: 'POST', headers: H, body: JSON.stringify(body) });
  if (!r.ok) throw new Error(`${r.status} ${(await r.text()).slice(0, 200)}`);
  return (await r.json()).article;
};

const done = [];
const stats = { native: 0, auto: 0, erreur: 0 };
let i = 0;
async function worker() {
  while (i < Math.min(todo.length, LIMIT)) {
    const { a, pos } = todo[i++];
    const name = `${a.code || 'sans-code'} photo ${pos}`;
    try {
      const orig = a[`original_${pos}`];
      let transparent = false;
      if (!/\.jpe?g(\?|$)/i.test(orig)) {
        const src = /\.(png|webp)(\?|$)/i.test(orig) ? orig : a[`plain_${pos}`];
        const img = sharp(Buffer.from(await (await fetch(src)).arrayBuffer()));
        transparent = (await img.metadata()).hasAlpha && !(await img.stats()).isOpaque;
      }
      if (transparent) {
        await cutout(a.id, pos, { action: 'native' });
        stats.native++;
        console.log(`${name} : déjà transparente`);
        continue;
      }
      let art = await cutout(a.id, pos, { action: 'make' });
      const box = await garmentBox(Buffer.from(await (await fetch(art[`cut_thumb_${pos}`])).arrayBuffer()));
      if (box && (box.x0 > 0.02 || box.y0 > 0.02 || box.x1 < 0.98 || box.y1 < 0.98)) art = await cutout(a.id, pos, { action: 'trim', box });
      done.push({ code: a.code, pos, thumb: art[`cut_thumb_${pos}`], plain: art[`plain_thumb_${pos}`] });
      stats.auto++;
      console.log(`${name} : détourée`);
    } catch (err) {
      stats.erreur++;
      console.log(`${name} : ERREUR ${err.message}`);
    }
  }
}
await Promise.all([worker(), worker(), worker()]);
console.log('Bilan :', JSON.stringify(stats));

// Planche de contrôle : originale | détourée, 6 paires par ligne
fs.mkdirSync('detourage/planches', { recursive: true });
const W = 180, Hh = 240, per = 6;
const tiles = [];
for (let k = 0; k < done.length; k++) {
  const d = done[k];
  const col = (k % per) * (2 * W + 24), row = Math.floor(k / per) * (Hh + 30);
  const cell = async (url, bg) => {
    const img = await sharp(Buffer.from(await (await fetch(url)).arrayBuffer())).resize(W - 8, Hh - 8, { fit: 'contain', background: { r: 0, g: 0, b: 0, alpha: 0 } }).png().toBuffer();
    return sharp({ create: { width: W, height: Hh, channels: 3, background: bg } }).composite([{ input: img, left: 4, top: 4 }]).png().toBuffer();
  };
  tiles.push({ input: Buffer.from(`<svg width="${2 * W}" height="24"><text x="2" y="17" font-size="15" font-family="sans-serif">${String(d.code).replace(/[<&]/g, '')} · ${d.pos}</text></svg>`), left: col, top: row });
  tiles.push({ input: await cell(d.plain, '#ffffff'), left: col, top: row + 24 });
  tiles.push({ input: await cell(d.thumb, '#2b2b2b'), left: col + W + 4, top: row + 24 });
}
if (done.length) {
  await sharp({ create: { width: per * (2 * W + 24), height: Math.ceil(done.length / per) * (Hh + 30), channels: 3, background: '#ffffff' } })
    .composite(tiles).jpeg({ quality: 78 }).toFile('detourage/planches/lot.jpg');
}
fs.writeFileSync('detourage/planches/bilan.json', JSON.stringify({ stats, done }, null, 1));
