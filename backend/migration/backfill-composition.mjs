#!/usr/bin/env node
// Remplit la composition des pièces existantes à partir du texte OCR de l'étiquette.
// Ne touche QUE les fiches dont la composition est vide. Rien n'est écrasé.
//   API_URL=… ADMIN_PASSWORD=… node migration/backfill-composition.mjs [--dry-run]
import { readFileSync } from 'node:fs';

const API_URL = (process.env.API_URL || '').replace(/\/+$/, '');
const H = { Authorization: 'Bearer ' + encodeURIComponent(process.env.ADMIN_PASSWORD || '') };
const DRY = process.argv.includes('--dry-run');
const html = readFileSync(new URL('../src/admin.html', import.meta.url), 'utf8');
const { parseComposition } = new Function(html.match(/\/\/ LABEL-PARSER-START([\s\S]*?)\/\/ LABEL-PARSER-END/)[1] + '; return { parseComposition };')();
const FIELDS = ['code', 'name', 'gamme', 'saison', 'type', 'num', 'collab', 'material', 'color', 'ad', 'ocr', 'verif'];

const res = await fetch(`${API_URL}/api/admin/articles`, { headers: H });
if (!res.ok) { console.error('API', res.status); process.exit(1); }
const { articles } = await res.json();
let done = 0, skipped = 0, none = 0;
for (const a of articles) {
  if (String(a.material || '').trim()) { skipped++; continue; }
  const compo = parseComposition(a.ocr || '');
  if (!compo) { none++; continue; }
  console.log(`${(a.code || '#' + a.id).padEnd(10)} → ${compo}`);
  if (DRY) { done++; continue; }
  const body = Object.fromEntries(FIELDS.map((f) => [f, a[f] ?? '']));
  body.material = compo;
  body.front = a.front;
  const r = await fetch(`${API_URL}/api/admin/articles/${a.id}`, { method: 'PUT', headers: { ...H, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  if (!r.ok) { console.error(`  ✗ ${a.code} : ${r.status}`); process.exitCode = 1; continue; }
  done++;
}
console.log(`\n===== Bilan =====\nCompositions ${DRY ? 'à remplir' : 'remplies'} : ${done}\nDéjà renseignées (non modifiées) : ${skipped}\nSans composition lisible : ${none}`);
