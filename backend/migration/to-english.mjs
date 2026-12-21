#!/usr/bin/env node
// Met en anglais la composition et la couleur déjà enregistrées (le reste est déjà en anglais).
//   API_URL=… ADMIN_PASSWORD=… node migration/to-english.mjs [--dry-run]
const API_URL = (process.env.API_URL || '').replace(/\/+$/, '');
const H = { Authorization: 'Bearer ' + encodeURIComponent(process.env.ADMIN_PASSWORD || '') };
const DRY = process.argv.includes('--dry-run');
const FIELDS = ['code', 'name', 'gamme', 'saison', 'type', 'num', 'collab', 'material', 'color', 'ad', 'ocr', 'verif'];

// Français → anglais (les expressions longues d'abord)
const WORDS = [
  ['résine acrylique', 'Acrylic resin'], ['mousse polyuréthane', 'Polyurethane foam'], ['fibre non spécifiée', 'Unspecified fiber'],
  ["cuir d'agneau", 'Lambskin leather'], ['cuir de vache', 'Cowhide leather'], ['simili cuir', 'Synthetic leather'],
  ['tissu secondaire', 'Secondary fabric'], ['fausse fourrure', 'Faux fur'],
  ['laine', 'Wool'], ['coton', 'Cotton'], ['lin', 'Linen'], ['soie', 'Silk'], ['acrylique', 'Acrylic'], ['rayonne', 'Rayon'],
  ['polyuréthane', 'Polyurethane'], ['acétate', 'Acetate'], ['cachemire', 'Cashmere'], ['alpaga', 'Alpaca'], ['chameau', 'Camel'],
  ['polyéthylène', 'Polyethylene'], ['duvet', 'Down'], ['plume', 'Feather'], ['autres', 'Other'], ['cuir', 'Leather'],
  ['extérieur', 'Shell'], ['doublure', 'Lining'], ['garnissage', 'Padding'], ['côtes', 'Rib'], ['capuche', 'Hood'],
  ['empiècements', 'Patchwork'], ['filet', 'Mesh'], ['ceinture', 'Belt'], ['franges', 'Fringe'], ['col', 'Collar'],
  // anglais en minuscules → majuscule (homogène)
  ['cotton', 'Cotton'], ['wool', 'Wool'], ['denim', 'Denim'], ['polyester', 'Polyester'], ['nylon', 'Nylon'],
];
const L = 'a-zà-ÿœæ';
function materialToEnglish(v) {
  let s = String(v || '');
  for (const [fr, en] of WORDS) s = s.replace(new RegExp(`(^|[^${L}])${fr.replace(/'/g, "['’]")}(?![${L}])`, 'gi'), (m, pre) => pre + en);
  return s.replace(/(\d)\s+%/g, '$1%').replace(/\s+:\s+/g, ': ').trim();
}

const COLOR_ALIASES = {
  noir: 'Black', blanc: 'White', 'écru': 'Ecru', ecru: 'Ecru', ivoire: 'Ecru', gris: 'Grey', gray: 'Grey', anthracite: 'Charcoal',
  marron: 'Brown', 'bleu marine': 'Navy', marine: 'Navy', bleu: 'Blue', 'bleu clair': 'Light blue', vert: 'Green', kaki: 'Khaki',
  rouge: 'Red', bordeaux: 'Burgundy', rose: 'Pink', jaune: 'Yellow', violet: 'Purple', argent: 'Silver', or: 'Gold',
  multicolore: 'Multicolor', motif: 'Pattern', beige: 'Beige', camel: 'Camel', orange: 'Orange',
};
const colorToEnglish = (v) => COLOR_ALIASES[String(v || '').trim().toLowerCase()] || v;

const res = await fetch(`${API_URL}/api/admin/articles`, { headers: H });
if (!res.ok) { console.error('API', res.status); process.exit(1); }
const { articles } = await res.json();
let changed = 0;
const toCheck = [];
for (const a of articles) {
  const material = materialToEnglish(a.material);
  const color = colorToEnglish(a.color);
  const diffs = [];
  if ((a.material || '') !== material) diffs.push(`composition « ${a.material} » → « ${material} »`);
  if ((a.color || '') !== (color || '')) diffs.push(`couleur « ${a.color} » → « ${color} »`);
  if (/[éèêàùçôîœ]/i.test(a.name || '') || /\b(veste|robe|jupe|chemise|pantalon|manteau|sac|pull)\b/i.test(a.name || '')) toCheck.push(`${a.code || '#' + a.id} : nom « ${a.name} »`);
  if (/[éèêàùçôîœ]/i.test(a.color || '') && color === a.color) toCheck.push(`${a.code || '#' + a.id} : couleur libre « ${a.color} »`);
  if (!diffs.length) continue;
  console.log(`${(a.code || '#' + a.id).padEnd(10)} ${diffs.join(' ; ')}`);
  changed++;
  if (DRY) continue;
  const body = Object.fromEntries(FIELDS.map((f) => [f, a[f] ?? '']));
  body.material = material;
  body.color = color;
  body.front = a.front;
  const r = await fetch(`${API_URL}/api/admin/articles/${a.id}`, { method: 'PUT', headers: { ...H, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  if (!r.ok) { console.error(`  ✗ ${a.code} : ${r.status}`); process.exitCode = 1; }
}
console.log(`\n===== Bilan =====\nFiches ${DRY ? 'à modifier' : 'modifiées'} : ${changed} sur ${articles.length}`);
if (toCheck.length) console.log('À vérifier à la main (texte libre en français) :\n  ' + toCheck.join('\n  '));
