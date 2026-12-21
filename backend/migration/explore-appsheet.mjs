#!/usr/bin/env node
// Explore l'app AppSheet en lecture seule : cherche les tables de référence par leur nom
// et affiche leur contenu. AppSheet ne permet pas de lister les tables, on essaie donc
// des noms probables + ceux écrits dans migration/explorer.txt (un par ligne).
import { readFileSync, existsSync } from 'node:fs';

const APP_ID = process.env.APPSHEET_APP_ID || 'b3c294e1-c530-4166-baea-cb6da2b1fff5';
const KEY = process.env.APPSHEET_KEY;
const BASE = (process.env.APPSHEET_API_BASE || 'https://api.appsheet.com/api/v2').replace(/\/+$/, '');
if (!KEY) { console.error('APPSHEET_KEY manquante'); process.exit(1); }

const roots = ['gamme', 'saison', 'type', 'collection', 'ligne', 'label', 'marque', 'brand', 'season', 'category', 'categorie', 'catégorie', 'code', 'ref', 'couleur', 'color', 'matiere', 'matière', 'material', 'collab'];
const names = new Set();
for (const r of roots) {
  for (const w of [r, r + 's', r + 'x']) {
    const cap = w[0].toUpperCase() + w.slice(1);
    for (const v of [w, cap, w.toUpperCase(), 'BD ' + cap, 'BD ' + w, 'Table ' + cap, 'Code ' + cap, 'Codes ' + cap, cap + ' Code', cap + ' CDG', 'BD ' + cap + ' CDG']) names.add(v);
  }
}
const extraFile = new URL('./explorer.txt', import.meta.url);
if (existsSync(extraFile)) {
  for (const line of readFileSync(extraFile, 'utf8').split('\n')) {
    const n = line.trim();
    if (n && !n.startsWith('#')) names.add(n);
  }
}

async function find(table) {
  const res = await fetch(`${BASE}/apps/${APP_ID}/tables/${encodeURIComponent(table)}/Action`, {
    method: 'POST',
    headers: { ApplicationAccessKey: KEY, 'Content-Type': 'application/json' },
    body: JSON.stringify({ Action: 'Find', Properties: { Locale: 'fr-FR' }, Rows: [] }),
  });
  if (!res.ok) return null;
  const text = await res.text();
  if (!text.trim()) return null;
  try {
    const data = JSON.parse(text);
    return Array.isArray(data) ? data : data.Rows || data.rows || null;
  } catch { return null; }
}

// Vérifie d'abord que la clé fonctionne sur la table principale
const main = await find('BD Comme des Garçons');
if (!main) { console.error('✗ La clé AppSheet ne fonctionne pas sur la table principale (clé invalide ou API désactivée).'); process.exit(1); }
console.log(`✓ Clé valide — table principale : ${main.length} lignes`);
console.log('Exemple de ligne principale :', JSON.stringify(main[0]));

if (existsSync(extraFile) && readFileSync(extraFile, 'utf8').includes('#dump-main')) {
  console.log('\n===== DUMP PRINCIPAL (code, ad, saison, ocr) =====');
  for (const r of main) console.log('DUMP ' + JSON.stringify({ code: r.code, ad: r.ad, saison: r.saison, gamme: r.gamme, type: r.type, num: r.num, ocr: r.ocr }));
}

const found = [];
const list = [...names];
for (let i = 0; i < list.length; i += 8) {
  const batch = list.slice(i, i + 8);
  const results = await Promise.all(batch.map(async (n) => [n, await find(n).catch(() => null)]));
  for (const [n, rows] of results) if (rows) found.push([n, rows]);
}

console.log(`\n${list.length} noms essayés, ${found.length} table(s) trouvée(s).`);
for (const [name, rows] of found) {
  console.log(`\n===== TABLE « ${name} » : ${rows.length} ligne(s) =====`);
  console.log('Colonnes :', rows.length ? Object.keys(rows[0]).join(', ') : '(vide)');
  for (const r of rows) console.log(JSON.stringify(r));
}
