#!/usr/bin/env node
// Compare les modèles d'IA de Cloudflare pour lire les vraies étiquettes (lecture seule).
//   API_URL=… ADMIN_PASSWORD=… node ocr-bench/ai-bench.mjs [modèle1,modèle2]
import { readFileSync } from 'node:fs';

const API_URL = (process.env.API_URL || '').replace(/\/+$/, '');
const H = { Authorization: 'Bearer ' + encodeURIComponent(process.env.ADMIN_PASSWORD || '') };
const html = readFileSync(new URL('../src/admin.html', import.meta.url), 'utf8');
const labelParser = new Function(html.match(/\/\/ LABEL-PARSER-START([\s\S]*?)\/\/ LABEL-PARSER-END/)[1] + '; return labelParser;')();
const P = labelParser(JSON.parse(readFileSync(new URL('../src/refs-seed.json', import.meta.url), 'utf8')));
const MODELS = (process.argv[2] || readFileSync(new URL('./ai-models.txt', import.meta.url), 'utf8'))
  .split(/[,\n]/).map((s) => s.trim()).filter((s) => s && !s.startsWith('#'));

const norm = (c) => String(c || '').trim().toUpperCase();
const { articles } = await (await fetch(`${API_URL}/api/admin/articles`, { headers: H })).json();
const samples = articles.filter((a) => a.tag_url && /^[0-9A-Z][A-Z]-[A-Z]\d{3}$/.test(norm(a.code)));
console.log(`${samples.length} étiquettes avec un code de référence valide. Modèles : ${MODELS.join(', ')}\n`);

for (const model of MODELS) {
  let ok = 0, okRaw = 0, wrong = 0, ad = 0, errors = 0, ms = 0;
  const misses = [];
  for (const a of samples) {
    let out;
    for (let attempt = 0; attempt < 2 && !out; attempt++) {
      const r = await fetch(`${API_URL}/api/admin/articles/${a.id}/tag/read?${model === 'google' ? 'engine=google' : 'engine=ai&model=' + encodeURIComponent(model)}`, { method: 'POST', headers: H });
      const body = await r.json().catch(() => ({}));
      if (r.ok) out = body; else if (attempt === 1) { errors++; misses.push(`${a.code}: ERREUR ${body.error || r.status}`); }
    }
    if (!out) continue;
    ms += out.ms || 0;
    // Le formulaire combine : code renvoyé par l'IA, puis détection dans le texte transcrit
    const fromCode = P.findCode(out.code || '');
    const fromText = P.findCode(out.text || '');
    const pick = (fromCode && fromCode.score >= 7) ? fromCode : (fromText && fromText.score >= 7) ? fromText : (fromCode || fromText);
    const code = pick ? pick.code : null;
    const year = out.ad || P.findAd(out.text || '') || '';
    if (norm(out.code) === norm(a.code)) okRaw++;
    if (code === norm(a.code)) ok++; else { if (code) wrong++; misses.push(`${a.code} AD${a.ad} → IA « ${out.code} » AD${out.ad} → retenu ${code}`); }
    if (year === String(a.ad)) ad++;
  }
  const n = samples.length;
  console.log(`===== ${model} =====`);
  console.log(`code exact ${ok}/${n} (brut IA ${okRaw})  faux ${wrong}  AD ${ad}/${n}  erreurs ${errors}  temps moyen ${Math.round(ms / Math.max(1, n - errors))} ms`);
  for (const m of misses) console.log('   ' + m);
  console.log('');
}
