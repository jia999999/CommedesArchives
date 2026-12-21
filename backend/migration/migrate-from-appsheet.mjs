#!/usr/bin/env node
// Migration AppSheet → Cloudflare (D1 + R2)
//
// Lit tous les articles de la table AppSheet, télécharge leurs photos et les envoie
// au nouveau Worker via son API d'administration. Rien n'est modifié côté AppSheet.
//
// Utilisation (depuis le dossier backend) :
//   APPSHEET_KEY="V2-..." API_URL="https://commedesarchives-api.xxx.workers.dev" ADMIN_PASSWORD="..." npm run migrate
//
// Options :
//   --dry-run      affiche ce qui serait importé, sans rien envoyer
//   --limit=N      n'importe que les N premiers articles (pour tester)
//
// Les articles déjà importés (même identifiant AppSheet) sont ignorés : on peut relancer
// le script sans créer de doublons, par exemple après une coupure.
//
// Si le module "sharp" est installé (npm install), le script crée aussi les versions
// web et miniature. Sinon, l'original est utilisé partout (plus lourd à afficher).

const APP_ID = process.env.APPSHEET_APP_ID || 'b3c294e1-c530-4166-baea-cb6da2b1fff5';
const TABLE = process.env.APPSHEET_TABLE || 'BD Comme des Garçons';
const APPSHEET_KEY = process.env.APPSHEET_KEY;
const API_URL = (process.env.API_URL || '').replace(/\/+$/, '');
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD;
const APPSHEET_API_BASE = (process.env.APPSHEET_API_BASE || 'https://api.appsheet.com/api/v2').replace(/\/+$/, '');
const KEY_COLUMN = process.env.LEGACY_KEY_COLUMN; // colonne clé AppSheet, détectée automatiquement sinon

const args = process.argv.slice(2);
const DRY_RUN = args.includes('--dry-run');
const TAGS = args.includes('--tags'); // importe seulement les photos d'étiquettes (pic_tag) des articles déjà importés
const LIMIT = Number((args.find((a) => a.startsWith('--limit=')) || '').split('=')[1]) || Infinity;

const FIELDS = ['code', 'name', 'gamme', 'saison', 'type', 'num', 'collab', 'material', 'color', 'ad', 'ocr', 'pic_tag', 'verif'];
const WEB_MAX = 2000, THUMB_MAX = 700;

function fail(msg) { console.error('✗ ' + msg); process.exit(1); }

let sharp = null;
try { sharp = (await import('sharp')).default; } catch { /* optionnel */ }

// ---------- AppSheet ----------

async function fetchAppSheetRows() {
  const url = `${APPSHEET_API_BASE}/apps/${APP_ID}/tables/${encodeURIComponent(TABLE)}/Action`;
  const res = await fetch(url, {
    method: 'POST',
    headers: { ApplicationAccessKey: APPSHEET_KEY, 'Content-Type': 'application/json' },
    body: JSON.stringify({ Action: 'Find', Properties: { Locale: 'fr-FR', Timezone: 'Europe/Paris' }, Rows: [] }),
  });
  if (!res.ok) fail(`AppSheet a répondu ${res.status} : ${await res.text()}`);
  const data = await res.json();
  const rows = Array.isArray(data) ? data : data.Rows || data.rows || data.value || [];
  return rows;
}

// Clés en minuscules pour accepter "Code" comme "code"
function lower(row) {
  const out = {};
  for (const [k, v] of Object.entries(row)) out[k.toLowerCase()] = v;
  return out;
}

export function legacyIdOf(row, lc) {
  if (KEY_COLUMN && row[KEY_COLUMN] != null) return String(row[KEY_COLUMN]);
  for (const k of ['id', 'row id', 'rowid', 'key', 'code']) {
    if (lc[k] != null && String(lc[k]).trim() !== '') return String(lc[k]).trim();
  }
  return lc._rownumber != null ? `row-${lc._rownumber}` : null;
}

export function photoUrl(value) {
  if (!value) return null;
  const v = String(value).trim();
  if (!v) return null;
  if (/^https?:\/\//.test(v)) {
    // Lien de partage Google Drive → lien de téléchargement direct
    const m = v.match(/drive\.google\.com\/(?:file\/d\/|open\?id=|uc\?(?:.*&)?id=)([a-zA-Z0-9_-]{20,})/);
    return m ? `https://drive.google.com/uc?export=download&id=${m[1]}` : v;
  }
  if (/^[a-zA-Z0-9_-]{25,}$/.test(v)) return `https://drive.google.com/uc?export=download&id=${v}`;
  return `https://www.appsheet.com/template/gettablefileurl?appName=${encodeURIComponent(APP_ID)}&tableName=${encodeURIComponent(TABLE)}&fileName=${encodeURIComponent(v)}`;
}

const EXT_BY_TYPE = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/gif': 'gif', 'image/avif': 'avif', 'image/heic': 'heic', 'image/heif': 'heif', 'image/tiff': 'tif' };

async function download(url) {
  const res = await fetch(url, { redirect: 'follow' });
  if (!res.ok) throw new Error(`téléchargement impossible (${res.status})`);
  const type = (res.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
  const buf = Buffer.from(await res.arrayBuffer());
  if (!type.startsWith('image/')) {
    throw new Error(`le lien ne renvoie pas une image (${type || 'type inconnu'}) — fichier Drive non public ?`);
  }
  const ext = EXT_BY_TYPE[type] || 'jpg';
  const disposition = res.headers.get('content-disposition') || '';
  const nm = disposition.match(/filename\*?=(?:UTF-8'')?"?([^";]+)"?/i);
  return { buf, type, ext, name: nm ? decodeURIComponent(nm[1]) : null };
}

// ---------- Nouvelle API ----------

async function api(path, opts = {}) {
  const headers = { Authorization: 'Bearer ' + encodeURIComponent(ADMIN_PASSWORD), ...(opts.headers || {}) };
  let body = opts.body;
  if (opts.json !== undefined) { headers['Content-Type'] = 'application/json'; body = JSON.stringify(opts.json); }
  const res = await fetch(API_URL + path, { method: opts.method || 'GET', headers, body });
  const text = await res.text();
  let data = null;
  try { data = JSON.parse(text); } catch { /* vide */ }
  if (!res.ok) throw new Error((data && data.error) || `Erreur ${res.status} sur ${path}`);
  return data;
}

async function putBlob(key, buf, type) {
  await api('/api/admin/blobs/' + key.split('/').map(encodeURIComponent).join('/'), {
    method: 'PUT',
    headers: { 'Content-Type': type },
    body: buf,
  });
}

async function makeVersion(buf, maxSide, quality) {
  return sharp(buf, { failOn: 'none' })
    .rotate() // applique l'orientation EXIF
    .resize({ width: maxSide, height: maxSide, fit: 'inside', withoutEnlargement: true })
    .webp({ quality })
    .toBuffer();
}

async function uploadPhoto(articleId, pos, file, fallbackName) {
  const rand = [...crypto.getRandomValues(new Uint8Array(8))].map((b) => b.toString(16).padStart(2, '0')).join('');
  const folder = `a/${articleId}/${pos === 'tag' ? 't' : pos}-${rand}`;
  await putBlob(`${folder}/original.${file.ext}`, file.buf, file.type);
  const body = { folder, original_ext: file.ext, original_name: file.name || fallbackName, original_size: file.buf.length };
  if (sharp) {
    try {
      const web = await makeVersion(file.buf, WEB_MAX, 88);
      const thumb = await makeVersion(file.buf, THUMB_MAX, 82);
      await putBlob(`${folder}/web.webp`, web, 'image/webp');
      await putBlob(`${folder}/thumb.webp`, thumb, 'image/webp');
      body.web_ext = 'webp';
      body.thumb_ext = 'webp';
    } catch (err) {
      console.warn(`    ! versions web impossibles (${err.message}), l'original sera affiché`);
    }
  }
  await api(pos === 'tag' ? `/api/admin/articles/${articleId}/tag` : `/api/admin/articles/${articleId}/photos/${pos}`, { method: 'POST', json: body });
}

async function importTags(rows) {
  const { articles } = await api('/api/admin/articles');
  const byLegacy = new Map(articles.filter((a) => a.legacy_id).map((a) => [a.legacy_id, a]));
  let done = 0, skipped = 0;
  const errors = [];
  for (const [i, row] of rows.entries()) {
    const lc = lower(row);
    const label = `[${i + 1}/${rows.length}] ${lc.code || ''}`;
    const article = byLegacy.get(legacyIdOf(row, lc));
    const url = photoUrl(lc.pic_tag);
    if (!article) { errors.push(`${label} : article introuvable dans la nouvelle base`); continue; }
    if (!url) { skipped++; console.log(`${label} — pas de photo d'étiquette`); continue; }
    if (article.tag_url) { skipped++; console.log(`${label} — étiquette déjà importée`); continue; }
    try {
      const file = await download(url);
      await uploadPhoto(article.id, 'tag', file, `etiquette.${file.ext}`);
      done++;
      console.log(`${label} ✓ étiquette (${(file.buf.length / 1048576).toFixed(1)} Mo)`);
    } catch (err) {
      errors.push(`${label} : ${err.message}`);
      console.warn(`${label} ✗ ${err.message}`);
    }
  }
  console.log(`\n===== Bilan étiquettes =====\nImportées : ${done}\nIgnorées : ${skipped}`);
  if (errors.length) { console.log(`Erreurs (${errors.length}) :\n  ` + errors.join('\n  ')); process.exitCode = 1; }
}

// ---------- Programme principal ----------

async function main() {
  if (!APPSHEET_KEY) fail('Variable APPSHEET_KEY manquante (clé d\'accès AppSheet actuelle)');
  if (!DRY_RUN && !API_URL) fail('Variable API_URL manquante (adresse du Worker déployé)');
  if (!DRY_RUN && !ADMIN_PASSWORD) fail('Variable ADMIN_PASSWORD manquante');

  console.log(`Lecture de la table AppSheet « ${TABLE} »…`);
  const rows = (await fetchAppSheetRows()).slice(0, LIMIT);
  console.log(`${rows.length} ligne(s) trouvée(s).`);
  if (!rows.length) return;
  console.log('Colonnes vues :', Object.keys(rows[0]).join(', '));
  if (!sharp) console.log('ℹ sharp non installé : pas de versions web, l\'original sera utilisé partout.');
  if (TAGS && !DRY_RUN) return importTags(rows);

  let existing = new Set();
  if (!DRY_RUN) {
    const { articles } = await api('/api/admin/articles');
    existing = new Set(articles.map((a) => a.legacy_id).filter(Boolean));
    console.log(`${existing.size} article(s) déjà importé(s) dans la nouvelle base.`);
  }

  const report = { created: 0, skipped: 0, photos: 0, photoErrors: [], errors: [] };

  for (const [i, row] of rows.entries()) {
    const lc = lower(row);
    const legacyId = legacyIdOf(row, lc);
    const label = `[${i + 1}/${rows.length}] ${lc.code || ''} ${lc.name || ''}`.trim();
    const pics = [1, 2, 3, 4, 5, 6].map((n) => ({ pos: n, url: photoUrl(lc[`pic_${n}`]) })).filter((p) => p.url);

    if (legacyId && existing.has(legacyId)) {
      report.skipped++;
      console.log(`${label} — déjà importé, ignoré`);
      continue;
    }
    if (DRY_RUN) {
      console.log(`${label} — ${pics.length} photo(s), accueil: ${lc.front ?? '?'}, id: ${legacyId}`);
      continue;
    }

    try {
      const data = { legacy_id: legacyId, front: lc.front };
      for (const f of FIELDS) data[f] = lc[f] == null ? null : (typeof lc[f] === 'object' ? JSON.stringify(lc[f]) : String(lc[f]));
      const { article } = await api('/api/admin/articles', { method: 'POST', json: data });
      report.created++;
      if (legacyId) existing.add(legacyId);
      console.log(`${label} → article #${article.id}`);

      for (const p of pics) {
        try {
          const file = await download(p.url);
          await uploadPhoto(article.id, p.pos, file, `pic_${p.pos}.${file.ext}`);
          report.photos++;
          console.log(`    ✓ photo ${p.pos} (${(file.buf.length / 1048576).toFixed(1)} Mo)`);
        } catch (err) {
          report.photoErrors.push(`${label} photo ${p.pos} : ${err.message}`);
          console.warn(`    ✗ photo ${p.pos} : ${err.message}`);
        }
      }
    } catch (err) {
      report.errors.push(`${label} : ${err.message}`);
      console.error(`${label} — ÉCHEC : ${err.message}`);
    }
  }

  console.log('\n===== Bilan =====');
  if (DRY_RUN) { console.log('Mode test : rien n\'a été envoyé.'); return; }
  console.log(`Articles créés : ${report.created}`);
  console.log(`Articles ignorés (déjà présents) : ${report.skipped}`);
  console.log(`Photos importées : ${report.photos}`);
  if (report.errors.length) console.log(`\nArticles en erreur (${report.errors.length}) :\n  ` + report.errors.join('\n  '));
  if (report.photoErrors.length) console.log(`\nPhotos en erreur (${report.photoErrors.length}) :\n  ` + report.photoErrors.join('\n  '));
  if (report.errors.length || report.photoErrors.length) {
    console.log('\nLes photos en erreur peuvent être ajoutées à la main depuis la page /admin.');
    process.exitCode = 1;
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((err) => fail(err.stack || err.message));
}
