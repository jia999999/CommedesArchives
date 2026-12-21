#!/usr/bin/env node
// Banc d'essai OCR sur les vraies photos d'étiquettes (lecture seule).
// Compare plusieurs réglages Tesseract et traitements d'image, et mesure combien
// de codes / années AD sont retrouvés par rapport aux valeurs enregistrées.
//
//   API_URL=… ADMIN_PASSWORD=… node ocr-bench/bench.mjs [--limit=N]
//   (ou IMAGES_DIR=dossier contenant <code>__<ad>.jpg pour un test local)
import { readFileSync, writeFileSync, mkdirSync, readdirSync } from 'node:fs';
import { execFile } from 'node:child_process';
import { tmpdir, cpus } from 'node:os';
import { join } from 'node:path';
import sharp from 'sharp';

const API_URL = (process.env.API_URL || '').replace(/\/+$/, '');
const PWD = process.env.ADMIN_PASSWORD;
const LIMIT = Number((process.argv.find((a) => a.startsWith('--limit=')) || '').split('=')[1]) || Infinity;
const CONCURRENCY = Math.max(2, cpus().length);

const html = readFileSync(new URL('../src/admin.html', import.meta.url), 'utf8');
const labelParser = new Function(html.match(/\/\/ LABEL-PARSER-START([\s\S]*?)\/\/ LABEL-PARSER-END/)[1] + '; return labelParser;')();
const refs = JSON.parse(readFileSync(new URL('../src/refs-seed.json', import.meta.url), 'utf8'));
const P = labelParser(refs);

const WORK = join(tmpdir(), 'ocr-bench');
mkdirSync(WORK, { recursive: true });

// ---------- Images ----------
async function loadSamples() {
  if (process.env.IMAGES_DIR) {
    return readdirSync(process.env.IMAGES_DIR).filter((f) => /\.(jpe?g|png|webp)$/i.test(f)).map((f) => {
      const [code, ad] = f.replace(/\.\w+$/, '').split('__');
      return { code, ad, file: join(process.env.IMAGES_DIR, f) };
    });
  }
  const res = await fetch(`${API_URL}/api/admin/articles`, { headers: { Authorization: 'Bearer ' + encodeURIComponent(PWD) } });
  if (!res.ok) throw new Error('API ' + res.status);
  const { articles } = await res.json();
  const out = [];
  for (const a of articles.filter((x) => x.tag_original).slice(0, LIMIT)) {
    const r = await fetch(a.tag_original);
    if (!r.ok) continue;
    const file = join(WORK, `src-${a.id}.img`);
    writeFileSync(file, Buffer.from(await r.arrayBuffer()));
    out.push({ id: a.id, code: a.code, ad: a.ad, file });
  }
  return out;
}

const VARIANTS = {
  // tel quel, simplement redimensionné
  raw: (img) => img.rotate().resize({ width: 2400, height: 2400, fit: 'inside', withoutEnlargement: false }),
  // niveaux de gris + contraste étiré
  gray: (img) => img.rotate().resize({ width: 2400, height: 2400, fit: 'inside', withoutEnlargement: false }).grayscale().normalise(),
  // noir et blanc
  bw: (img) => img.rotate().resize({ width: 2400, height: 2400, fit: 'inside', withoutEnlargement: false }).grayscale().normalise().sharpen().threshold(150),
};

const WL = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-';
const CONFIGS = {
  eng: ['-l', 'eng', '--psm', '3'],
  'eng+jpn': ['-l', 'eng+jpn', '--psm', '3'],
  'jpn+eng': ['-l', 'jpn+eng', '--psm', '3'],
  'eng-sparse': ['-l', 'eng', '--psm', '11'],
  'eng-whitelist': ['-l', 'eng', '--psm', '11', '-c', `tessedit_char_whitelist=${WL}`],
  'jpn+eng-sparse': ['-l', 'jpn+eng', '--psm', '11'],
};

function tesseract(file, args) {
  return new Promise((resolve) => {
    const t0 = Date.now();
    execFile('tesseract', [file, '-', ...args], { maxBuffer: 1 << 24, env: { ...process.env, OMP_THREAD_LIMIT: '1' } }, (err, out) => resolve({ text: err ? '' : out, ms: Date.now() - t0 }));
  });
}

async function pool(items, fn) {
  const results = new Array(items.length);
  let i = 0;
  await Promise.all(Array.from({ length: CONCURRENCY }, async () => {
    while (i < items.length) { const k = i++; results[k] = await fn(items[k], k); }
  }));
  return results;
}

const norm = (c) => String(c || '').trim().toUpperCase();
const isValidTruth = (s) => /^[0-9A-Z][A-Z]-[A-Z]\d{3}$/.test(norm(s.code));

async function main() {
  const samples = await loadSamples();
  const valid = samples.filter(isValidTruth);
  console.log(`${samples.length} photos d'étiquettes, ${valid.length} avec un code de référence valide.\n`);

  // Prépare les variantes (+ rotations pour la meilleure)
  const prepared = await pool(valid, async (s) => {
    const files = {};
    for (const [v, f] of Object.entries(VARIANTS)) {
      files[v] = join(WORK, `${s.id || s.code}-${v}.png`);
      await f(sharp(s.file, { failOn: 'none' })).png().toFile(files[v]);
    }
    for (const deg of [90, 180, 270]) {
      files['gray' + deg] = join(WORK, `${s.id || s.code}-gray${deg}.png`);
      await sharp(files.gray).rotate(deg).png().toFile(files['gray' + deg]);
    }
    return { ...s, files };
  });

  // Toutes les combinaisons variante × réglage
  const COMBOS = [
    'gray/eng', 'gray/eng-whitelist', 'bw/eng-whitelist', 'gray/eng+jpn', 'gray/jpn+eng', 'raw/eng+jpn', 'bw/eng+jpn',
    'gray/eng-sparse', 'gray90/eng-whitelist', 'gray270/eng-whitelist', 'gray180/eng-whitelist',
  ];
  const jobs = [];
  for (const k of COMBOS) for (const s of prepared) { const [v, c] = k.split('/'); jobs.push({ s, v, c }); }
  console.log(`${jobs.length} lectures à faire…`);
  const remaining = new Map(COMBOS.map((k) => [k, prepared.length]));
  const partial = new Map();
  const results = await pool(jobs, async (j) => {
    const r = await tesseract(j.s.files[j.v], CONFIGS[j.c]);
    const p = P.parse(r.text);
    const key = `${j.v}/${j.c}`;
    const out = { key, sample: j.s, code: p.code, ad: p.ad, ms: r.ms };
    if (!partial.has(key)) partial.set(key, []);
    partial.get(key).push(out);
    remaining.set(key, remaining.get(key) - 1);
    if (remaining.get(key) === 0) {
      const rs = partial.get(key);
      const ok = rs.filter((x) => norm(x.code) === norm(x.sample.code)).length;
      const bad = rs.filter((x) => x.code && norm(x.code) !== norm(x.sample.code)).length;
      const ad = rs.filter((x) => x.ad && x.ad === String(x.sample.ad)).length;
      console.log(`[fini] ${key.padEnd(24)} code ${ok}/${rs.length}  faux ${bad}  AD ${ad}  ${Math.round(rs.reduce((a, x) => a + x.ms, 0) / rs.length)} ms`);
    }
    return out;
  });

  const byKey = new Map();
  for (const r of results) {
    if (!byKey.has(r.key)) byKey.set(r.key, new Map());
    byKey.get(r.key).set(r.sample.code + '#' + (r.sample.id || ''), r);
  }

  const table = [];
  for (const [key, m] of byKey) {
    const rs = [...m.values()];
    const code = rs.filter((r) => norm(r.code) === norm(r.sample.code)).length;
    const wrong = rs.filter((r) => r.code && norm(r.code) !== norm(r.sample.code)).length;
    const ad = rs.filter((r) => r.ad && r.ad === String(r.sample.ad)).length;
    const ms = Math.round(rs.reduce((a, r) => a + r.ms, 0) / rs.length);
    table.push({ key, code, wrong, ad, ms, n: rs.length });
  }
  table.sort((a, b) => b.code - a.code || a.wrong - b.wrong || a.ms - b.ms);
  console.log('\n===== RÉSULTATS PAR RÉGLAGE (code exact / faux code / AD exact / temps moyen) =====');
  for (const t of table) console.log(`${t.key.padEnd(28)} code ${String(t.code).padStart(3)}/${t.n}  faux ${String(t.wrong).padStart(2)}  AD ${String(t.ad).padStart(3)}  ${t.ms} ms`);

  // Cascades : on essaie les réglages dans l'ordre jusqu'à trouver un code complet (lettres connues)
  const strongCode = (r) => r.code && P.findCode(r.code) && P.findCode(r.code).score >= 7;
  function cascade(keys) {
    let code = 0, wrong = 0, ad = 0, totalMs = 0;
    for (const s of prepared) {
      const id = s.code + '#' + (s.id || '');
      let got = null, gotAd = null;
      for (const k of keys) {
        const r = byKey.get(k).get(id);
        totalMs += r.ms;
        if (!gotAd && r.ad) gotAd = r.ad;
        if (strongCode(r)) { got = r.code; break; }
      }
      if (!got) for (const k of keys) { const r = byKey.get(k).get(id); if (r.code) { got = r.code; break; } }
      if (got && norm(got) === norm(s.code)) code++; else if (got) wrong++;
      if (gotAd === String(s.ad)) ad++;
    }
    return { code, wrong, ad, ms: Math.round(totalMs / prepared.length) };
  }
  const top = table.slice(0, 6).map((t) => t.key);
  const candidatesAll = [
    top.slice(0, 2), top.slice(0, 3), top.slice(0, 4),
    ['gray/eng+jpn', 'gray/eng-whitelist'],
    ['gray/eng+jpn', 'gray/eng-whitelist', 'bw/eng-whitelist'],
    ['gray/jpn+eng', 'gray/eng-whitelist', 'bw/eng-whitelist'],
    ['gray/eng+jpn', 'gray/eng-whitelist', 'gray90/eng+jpn', 'gray270/eng+jpn'],
    ['gray/eng+jpn', 'gray/eng-whitelist', 'bw/eng-whitelist', 'gray90/eng-whitelist', 'gray270/eng-whitelist', 'gray180/eng-whitelist'],
    ['gray/eng', 'gray/eng-whitelist', 'bw/eng-whitelist'],
  ];
  const candidates = candidatesAll.filter((c) => c.every((k) => byKey.has(k)));
  console.log('\n===== CASCADES (on passe au réglage suivant si le code n\'est pas trouvé) =====');
  for (const c of candidates) {
    const r = cascade(c);
    console.log(`${c.join(' → ')}\n    code ${r.code}/${prepared.length}  faux ${r.wrong}  AD ${r.ad}  temps moyen ${r.ms} ms`);
  }

  // Détail des échecs pour le meilleur réglage simple
  const best = byKey.get(table[0].key);
  console.log(`\n===== ÉCHECS DE « ${table[0].key} » =====`);
  for (const r of best.values()) if (norm(r.code) !== norm(r.sample.code)) console.log(`attendu ${r.sample.code} AD${r.sample.ad} → lu ${r.code} AD${r.ad}`);
}

main().catch((e) => { console.error(e); process.exit(1); });
