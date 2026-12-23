// COMMEdesARCHIVES — API Cloudflare Worker
//
// Routes publiques (lecture seule) :
//   GET  /api/articles              liste de tous les articles avec les URLs des photos
//   GET  /api/articles/:id          un article
//   GET  /img/<clé>                 une image stockée dans R2
//   GET  /admin                     page d'administration (protégée par mot de passe côté API)
//
// Routes d'administration (en-tête  Authorization: Bearer <mot de passe>) :
//   GET    /api/admin/check
//   GET    /api/admin/articles                     liste complète (avec legacy_id et originaux)
//   POST   /api/admin/articles                     créer un article (JSON)
//   PUT    /api/admin/articles/:id                 modifier un article (JSON)
//   DELETE /api/admin/articles/:id                 supprimer un article et ses photos
//   PUT    /api/admin/blobs/<clé>                  envoyer un fichier image brut vers R2
//   POST   /api/admin/articles/:id/photos/:pos     enregistrer une photo envoyée (JSON)
//   DELETE /api/admin/articles/:id/photos/:pos     supprimer une photo
//   POST   /api/admin/articles/:id/photos/swap     échanger deux positions {from, to}
//   POST   /api/admin/articles/:id/photos/:pos/cutout  détourage {action: make|trim|upload|auto|ok|off|native, box, ext, level} (?dry=1 : aperçu)
//
// Les photos sont envoyées en flux direct vers R2 (aucun traitement côté serveur),
// pour rester dans la limite de 10 ms de calcul par requête du plan gratuit.

import ADMIN_HTML from './admin.html';
import SCHEMA_SQL from '../schema.sql';
// Thème commun au site et au formulaire (fichier theme.css à la racine du dépôt)
import THEME_CSS from '../../theme.css';
import APP_JS from '../../app.js';
import REFS_SEED from './refs-seed.json';
import { Buffer } from 'node:buffer';
import ICON_180 from './icons/admin-180.png';
import ICON_192 from './icons/admin-192.png';
import ICON_512 from './icons/admin-512.png';

// Application installable : manifeste + icônes de l'admin
const ADMIN_MANIFEST = JSON.stringify({
  name: 'COMME des ARCHIVES — Admin',
  short_name: 'CdA Admin',
  start_url: '/admin',
  scope: '/admin',
  display: 'standalone',
  background_color: '#fafafa',
  theme_color: '#ffffff',
  icons: [
    { src: '/admin/icon-192.png', sizes: '192x192', type: 'image/png' },
    { src: '/admin/icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'any maskable' },
  ],
});
const ADMIN_ICONS = { '/admin/icon-180.png': ICON_180, '/admin/icon-192.png': ICON_192, '/admin/icon-512.png': ICON_512 };

export const FIELDS = ['code', 'name', 'gamme', 'saison', 'type', 'num', 'collab', 'material', 'color', 'ad', 'ocr', 'verif'];
// Colonnes ajoutées après la création de la base (ajoutées automatiquement si absentes)
const LATER_COLUMNS = [...FIELDS, 'pic_tag', 'tag_original', 'tag_web', 'tag_thumb', 'tag_name'];
// Détourage (fond transparent) : versions ajoutées à côté des photos d'origine, jamais à leur place
//   cut_state : 'auto' (détourage automatique affiché), 'ok' (vérifié), 'off' (refusé : photo d'origine affichée),
//               'native' (la photo d'origine est déjà sur fond transparent)
const PHOTO_LATER_COLUMNS = ['key_cut_web', 'key_cut_thumb', 'cut_state', 'cut_at', 'cut_level'];
const CUT_LEVELS = ['fort', 'moyen', 'doux'];
const CUT_SHOWN = new Set(['auto', 'ok']);
const CUT_SIZE = 2000;
const CUT_THUMB_SIZE = 700;
const REF_KINDS = ['gamme', 'saison', 'type'];
const API_VERSION = 9;
const MAX_PHOTOS = 6;
const MAX_FIELD_LENGTH = 2000;

// ---------- Lecture des étiquettes par l'IA de Cloudflare ----------
export const OCR_MODELS = [
  '@cf/meta/llama-4-scout-17b-16e-instruct',
  '@cf/mistralai/mistral-small-3.1-24b-instruct',
  '@cf/google/gemma-3-12b-it',
  '@cf/meta/llama-3.2-11b-vision-instruct',
];
export const DEFAULT_OCR_MODEL = OCR_MODELS[0];
const OCR_PROMPT = `This is a photo of a COMME des GARÇONS garment care label. It contains Japanese and English text. The photo may be rotated or upside down: read it in the right orientation.
1. Find the product number (品番). It always has this exact shape: one character (letter or digit), one letter, a hyphen, one letter, three digits. Examples: HN-T048, 1F-B006, PG-K507, YE-T006. Read it very carefully, character by character (0 is a digit, O is a letter).
2. Find the year printed as "AD" followed by four digits (example: AD2004).
3. Transcribe all the text you can read on the label, line by line, keeping the Japanese.
Reply ONLY with JSON: {"code": "...", "ad": "....", "text": "..."}. Use "" when something is not visible.`;

async function readLabelWithAI(env, bytes, contentType, model = DEFAULT_OCR_MODEL) {
  if (!env.AI) throw new HttpError(500, 'IA non configurée (binding AI manquant)');
  if (!OCR_MODELS.includes(model)) throw new HttpError(400, 'Modèle inconnu');
  const dataUrl = `data:${contentType};base64,${Buffer.from(bytes).toString('base64')}`;
  const run = (input) => env.AI.run(model, input);
  let out;
  const t0 = Date.now();
  if (model.includes('llama-3.2-11b-vision')) {
    const input = { messages: [{ role: 'user', content: OCR_PROMPT }], image: dataUrl, max_tokens: 700, temperature: 0 };
    try { out = await run(input); } catch (err) {
      if (!/agree/i.test(String(err && err.message))) throw err;
      await run({ prompt: 'agree' }); // licence Meta acceptée une fois pour toutes
      out = await run(input);
    }
  } else {
    out = await run({
      messages: [{ role: 'user', content: [{ type: 'text', text: OCR_PROMPT }, { type: 'image_url', image_url: { url: dataUrl } }] }],
      max_tokens: 700,
      temperature: 0,
    });
  }
  const raw = typeof out === 'string' ? out
    : out?.response != null ? (typeof out.response === 'string' ? out.response : JSON.stringify(out.response))
    : out?.choices?.[0]?.message?.content ?? JSON.stringify(out);
  const parsed = parseAiJson(raw);
  return { engine: 'ai', model, ms: Date.now() - t0, raw, code: parsed.code || '', ad: String(parsed.ad || '').replace(/\D/g, '').slice(0, 4), text: parsed.text || raw, usage: out?.usage };
}

// Garde-fou : nombre maximum de lectures Google par mois (1 000 gratuites chez Google, marge de sécurité)
const GOOGLE_MONTHLY_LIMIT_DEFAULT = 900;
const monthKey = () => new Date().toISOString().slice(0, 7);
function googleLimit(env) {
  const n = Number(env.GOOGLE_MONTHLY_LIMIT);
  return Number.isFinite(n) && n >= 0 ? Math.min(n, 1000) : GOOGLE_MONTHLY_LIMIT_DEFAULT;
}
async function ocrUsage(env, engine) {
  const row = await env.DB.prepare('SELECT count FROM ocr_usage WHERE month = ? AND engine = ?').bind(monthKey(), engine).first();
  return row ? row.count : 0;
}
async function countOcr(env, engine) {
  await env.DB.prepare(
    'INSERT INTO ocr_usage (month, engine, count) VALUES (?, ?, 1) ON CONFLICT(month, engine) DO UPDATE SET count = count + 1'
  ).bind(monthKey(), engine).run();
}

// OCR Google Cloud Vision (le même moteur de Google qu'AppSheet) — clé dans le secret GOOGLE_VISION_KEY
async function readLabelWithGoogle(env, bytes) {
  const t0 = Date.now();
  const res = await fetch(`https://vision.googleapis.com/v1/images:annotate?key=${encodeURIComponent(env.GOOGLE_VISION_KEY)}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      requests: [{
        image: { content: Buffer.from(bytes).toString('base64') },
        features: [{ type: 'TEXT_DETECTION' }],
        imageContext: { languageHints: ['ja', 'en'] },
      }],
    }),
  });
  const data = await res.json().catch(() => ({}));
  const r = data.responses && data.responses[0];
  const err = (data.error && data.error.message) || (r && r.error && r.error.message);
  if (!res.ok || err) throw new Error('Google Vision : ' + (err || res.status));
  const text = (r && (r.fullTextAnnotation?.text || r.textAnnotations?.[0]?.description)) || '';
  return { engine: 'google', model: 'google-vision', ms: Date.now() - t0, code: '', ad: '', text: text.trim() };
}

export function parseAiJson(raw) {
  const s = String(raw || '').replace(/```(?:json)?/gi, '');
  const m = s.match(/\{[\s\S]*\}/);
  if (m) {
    try { return JSON.parse(m[0]); } catch { /* texte libre */ }
    const field = (k) => (m[0].match(new RegExp(`"${k}"\\s*:\\s*"([^"]*)"`)) || [])[1];
    return { code: field('code'), ad: field('ad'), text: field('text') };
  }
  return { text: s };
}
const MAX_UPLOAD_BYTES = 95 * 1024 * 1024; // le plan gratuit refuse les requêtes > 100 Mo

// a/<article>/<position>-<aléatoire>/<version>.<extension>
const BLOB_KEY_RE = /^a\/(\d+)\/([1-6t])-([a-z0-9]{8,32})\/(original|web|thumb|cut-web|cut-thumb)\.(jpg|jpeg|png|webp|gif|avif|heic|heif|tif|tiff)$/;
const FOLDER_RE = /^a\/(\d+)\/([1-6t])-([a-z0-9]{8,32})$/;
const EXT_RE = /^(jpg|jpeg|png|webp|gif|avif|heic|heif|tif|tiff)$/;

const CONTENT_TYPES = {
  jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp', gif: 'image/gif',
  avif: 'image/avif', heic: 'image/heic', heif: 'image/heif', tif: 'image/tiff', tiff: 'image/tiff',
};

class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const isAdminApi = url.pathname.startsWith('/api/admin');
    // Le catalogue (autre adresse) peut utiliser l'admin : autorisation CORS pour les sites listés
    if (isAdminApi && request.method === 'OPTIONS') {
      const h = adminCors(request, env);
      return new Response(null, { status: h ? 204 : 403, headers: h || {} });
    }
    let res;
    try {
      res = await route(request, env, ctx);
    } catch (err) {
      if (err instanceof HttpError) res = json({ error: err.message }, err.status);
      else { console.error(err); res = json({ error: 'Erreur interne du serveur' }, 500); }
    }
    const h = isAdminApi && adminCors(request, env);
    if (h) {
      res = new Response(res.body, res);
      for (const [k, v] of Object.entries(h)) res.headers.set(k, v);
    }
    return res;
  },
};

export function adminOrigins(env) {
  return String(env.ADMIN_ORIGINS || '').split(',').map((o) => o.trim().replace(/\/+$/, '')).filter(Boolean);
}

function adminCors(request, env) {
  const origin = request.headers.get('Origin');
  if (!origin || !adminOrigins(env).includes(origin)) return null;
  return {
    'Access-Control-Allow-Origin': origin,
    'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
    'Access-Control-Allow-Headers': 'Authorization, Content-Type',
    'Access-Control-Max-Age': '86400',
    Vary: 'Origin',
  };
}

// Crée les tables au premier lancement (aucune commande à taper à la main)
const schemaReady = new WeakMap(); // une vérification par base de données
function ensureSchema(env) {
  let ready = schemaReady.get(env.DB);
  if (!ready) {
    const statements = SCHEMA_SQL
      .split('\n').filter((l) => !l.trim().startsWith('--')).join('\n')
      .split(';').map((x) => x.trim()).filter(Boolean);
    ready = env.DB.batch(statements.map((sql) => env.DB.prepare(sql)))
      .then(async () => {
        // Ajoute les colonnes apparues après la création de la base
        const { results } = await env.DB.prepare('PRAGMA table_info(articles)').all();
        const have = new Set(results.map((c) => c.name));
        const missing = LATER_COLUMNS.filter((f) => !have.has(f));
        if (missing.length) await env.DB.batch(missing.map((f) => env.DB.prepare(`ALTER TABLE articles ADD COLUMN ${f} TEXT`)));
        const photoCols = new Set((await env.DB.prepare('PRAGMA table_info(photos)').all()).results.map((c) => c.name));
        const missingPhoto = PHOTO_LATER_COLUMNS.filter((f) => !photoCols.has(f));
        if (missingPhoto.length) await env.DB.batch(missingPhoto.map((f) => env.DB.prepare(`ALTER TABLE photos ADD COLUMN ${f} TEXT`)));
        // Tables de correspondance : remplies au premier lancement avec celles d'AppSheet
        const count = await env.DB.prepare('SELECT COUNT(*) AS n FROM refs').first();
        if (!count || !count.n) {
          const rows = REF_KINDS.flatMap((k) => REFS_SEED[k].map((r) => ({ kind: k, ...r })));
          await env.DB.prepare(insertRefsSql(rows)).run();
        }
      })
      .catch((err) => { schemaReady.delete(env.DB); throw err; });
    schemaReady.set(env.DB, ready);
  }
  return ready;
}

async function route(request, env) {
  const url = new URL(request.url);
  if (!url.pathname.startsWith('/img/') && url.pathname !== '/admin') await ensureSchema(env);
  const path = url.pathname.replace(/\/+$/, '') || '/';
  const method = request.method;

  // --- Public ---
  if (method === 'OPTIONS' && path.startsWith('/api/') && !path.startsWith('/api/admin')) {
    return new Response(null, { status: 204, headers: publicCors(env) });
  }
  if (method === 'GET' && path === '/') {
    return Response.redirect(url.origin + '/admin', 302);
  }
  if (method === 'GET' && path === '/admin/manifest.webmanifest') {
    return new Response(ADMIN_MANIFEST, { headers: { 'Content-Type': 'application/manifest+json', 'Cache-Control': 'public, max-age=86400' } });
  }
  if (method === 'GET' && ADMIN_ICONS[path]) {
    return new Response(ADMIN_ICONS[path], { headers: { 'Content-Type': 'image/png', 'Cache-Control': 'public, max-age=604800' } });
  }
  if (method === 'GET' && path === '/admin') {
    // Intégrable uniquement dans le catalogue (sites listés dans ADMIN_ORIGINS)
    const origins = adminOrigins(env);
    return new Response(ADMIN_HTML.replace('/*__THEME__*/', THEME_CSS).replace('/*__APP_JS__*/', APP_JS).replace('/*__ADMIN_ORIGINS__*/[]', JSON.stringify(origins)), {
      headers: {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
        'Content-Security-Policy': `frame-ancestors 'self' ${origins.join(' ')}`.trim(),
        'Referrer-Policy': 'same-origin',
      },
    });
  }
  if ((method === 'GET' || method === 'HEAD') && path.startsWith('/img/')) {
    return serveImage(request, env, decodeURIComponent(url.pathname.slice(5)), url.searchParams.get('k'));
  }
  if (method === 'GET' && path === '/api/health') {
    return json({ ok: true, version: API_VERSION, fields: FIELDS, ocr: env.GOOGLE_VISION_KEY ? 'google' : 'ai' }, 200, publicCors(env));
  }
  if (method === 'GET' && path === '/api/articles') {
    const articles = await listArticles(env, url, { admin: false });
    return json({ articles }, 200, { ...publicCors(env), 'Cache-Control': 'public, max-age=60' });
  }
  let m;
  if (method === 'GET' && (m = path.match(/^\/api\/articles\/(\d+)$/))) {
    const article = await getArticle(env, url, Number(m[1]), { admin: false });
    if (!article) throw new HttpError(404, 'Article introuvable');
    return json({ article }, 200, { ...publicCors(env), 'Cache-Control': 'public, max-age=60' });
  }

  // --- Administration ---
  if (path.startsWith('/api/admin/') || path === '/api/admin') {
    await requireAdmin(request, env);
    return adminRoute(request, env, url, path, method);
  }

  throw new HttpError(404, 'Page introuvable');
}

async function adminRoute(request, env, url, path, method) {
  let m;
  if (method === 'GET' && path === '/api/admin/check') return json({ ok: true });

  if (path === '/api/admin/articles') {
    if (method === 'GET') return json({ articles: await listArticles(env, url, { admin: true }) });
    if (method === 'POST') {
      const body = await readJson(request);
      const data = cleanArticle(body);
      const legacyId = body.legacy_id != null && body.legacy_id !== '' ? String(body.legacy_id).slice(0, 200) : null;
      const cols = [...FIELDS, 'front', 'legacy_id'];
      let res;
      try {
        res = await env.DB.prepare(
          `INSERT INTO articles (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')}) RETURNING id`
        ).bind(...FIELDS.map((f) => data[f]), data.front, legacyId).first();
      } catch (err) {
        if (/UNIQUE/i.test(String(err && err.message))) throw new HttpError(409, 'Cet article a déjà été importé');
        throw err;
      }
      return json({ article: await getArticle(env, url, res.id, { admin: true }) }, 201);
    }
  }

  if ((m = path.match(/^\/api\/admin\/articles\/(\d+)$/))) {
    const id = Number(m[1]);
    if (method === 'GET') {
      const article = await getArticle(env, url, id, { admin: true });
      if (!article) throw new HttpError(404, 'Article introuvable');
      return json({ article });
    }
    if (method === 'PUT') {
      await assertArticle(env, id);
      const data = cleanArticle(await readJson(request));
      await env.DB.prepare(
        `UPDATE articles SET ${FIELDS.map((f) => `${f} = ?`).join(', ')}, front = ?, updated_at = datetime('now') WHERE id = ?`
      ).bind(...FIELDS.map((f) => data[f]), data.front, id).run();
      return json({ article: await getArticle(env, url, id, { admin: true }) });
    }
    if (method === 'DELETE') {
      await assertArticle(env, id);
      const { results } = await env.DB.prepare('SELECT * FROM photos WHERE article_id = ?').bind(id).all();
      const art = await env.DB.prepare('SELECT tag_original, tag_web, tag_thumb FROM articles WHERE id = ?').bind(id).first();
      await env.DB.batch([
        env.DB.prepare('DELETE FROM photos WHERE article_id = ?').bind(id),
        env.DB.prepare('DELETE FROM articles WHERE id = ?').bind(id),
      ]);
      await deleteKeys(env, [...results.flatMap(photoKeys), ...tagKeys(art)]);
      return json({ ok: true });
    }
  }

  if (method === 'PUT' && path.startsWith('/api/admin/blobs/')) {
    const key = decodeURIComponent(url.pathname.slice('/api/admin/blobs/'.length));
    const km = key.match(BLOB_KEY_RE);
    if (!km) throw new HttpError(400, 'Clé de fichier invalide');
    await assertArticle(env, Number(km[1]));
    const length = Number(request.headers.get('Content-Length') || 0);
    if (!length) throw new HttpError(411, 'Taille du fichier manquante');
    if (length > MAX_UPLOAD_BYTES) throw new HttpError(413, 'Fichier trop lourd (95 Mo maximum)');
    if (!request.body) throw new HttpError(400, 'Fichier vide');
    await env.PHOTOS.put(key, request.body, {
      httpMetadata: {
        contentType: CONTENT_TYPES[km[5]],
        cacheControl: 'public, max-age=31536000, immutable',
      },
    });
    return json({ ok: true, key }, 201);
  }

  if (method === 'POST' && (m = path.match(/^\/api\/admin\/articles\/(\d+)\/photos\/swap$/))) {
    const id = Number(m[1]);
    await assertArticle(env, id);
    const { from, to } = await readJson(request);
    const a = Number(from), b = Number(to);
    if (![a, b].every((p) => Number.isInteger(p) && p >= 1 && p <= MAX_PHOTOS) || a === b) {
      throw new HttpError(400, 'Positions invalides');
    }
    const get = (p) => env.DB.prepare('SELECT * FROM photos WHERE article_id = ? AND position = ?').bind(id, p).first();
    const [pa, pb] = await Promise.all([get(a), get(b)]);
    const del = (p) => env.DB.prepare('DELETE FROM photos WHERE article_id = ? AND position = ?').bind(id, p);
    const ins = (row, p) => env.DB.prepare(
      `INSERT INTO photos (article_id, position, key_original, key_web, key_thumb, original_name, original_size, key_cut_web, key_cut_thumb, cut_state, cut_at, cut_level)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).bind(id, p, row.key_original, row.key_web, row.key_thumb, row.original_name ?? null, row.original_size ?? null,
      row.key_cut_web ?? null, row.key_cut_thumb ?? null, row.cut_state ?? null, row.cut_at ?? null, row.cut_level ?? null);
    const stmts = [del(a), del(b)];
    if (pa) stmts.push(ins(pa, b));
    if (pb) stmts.push(ins(pb, a));
    await env.DB.batch(stmts);
    return json({ article: await getArticle(env, url, id, { admin: true }) });
  }

  if ((m = path.match(/^\/api\/admin\/articles\/(\d+)\/photos\/([1-6])$/))) {
    const id = Number(m[1]);
    const pos = Number(m[2]);
    await assertArticle(env, id);
    const old = await env.DB.prepare('SELECT * FROM photos WHERE article_id = ? AND position = ?').bind(id, pos).first();

    if (method === 'DELETE') {
      if (!old) throw new HttpError(404, 'Photo introuvable');
      await env.DB.prepare('DELETE FROM photos WHERE article_id = ? AND position = ?').bind(id, pos).run();
      await deleteKeys(env, photoKeys(old));
      return json({ article: await getArticle(env, url, id, { admin: true }) });
    }

    if (method === 'POST') {
      const body = await readJson(request);
      const { keyOriginal, keyWeb, keyThumb } = await resolveUploadedKeys(env, body, id, String(pos));
      const name = body.original_name ? String(body.original_name).slice(0, 300) : null;
      const size = Number.isFinite(Number(body.original_size)) ? Number(body.original_size) : null;
      await env.DB.prepare(
        `INSERT INTO photos (article_id, position, key_original, key_web, key_thumb, original_name, original_size)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(article_id, position) DO UPDATE SET
           key_original = excluded.key_original, key_web = excluded.key_web, key_thumb = excluded.key_thumb,
           original_name = excluded.original_name, original_size = excluded.original_size,
           key_cut_web = NULL, key_cut_thumb = NULL, cut_state = NULL, cut_at = NULL, cut_level = NULL`
      ).bind(id, pos, keyOriginal, keyWeb, keyThumb, name, size).run();
      await env.DB.prepare("UPDATE articles SET updated_at = datetime('now') WHERE id = ?").bind(id).run();

      if (old) {
        const keep = new Set([keyOriginal, keyWeb, keyThumb]);
        await deleteKeys(env, photoKeys(old).filter((k) => !keep.has(k)));
      }
      return json({ article: await getArticle(env, url, id, { admin: true }) });
    }
  }

  // Détourage d'une photo : POST /api/admin/articles/:id/photos/:pos/cutout {action}
  if (method === 'POST' && (m = path.match(/^\/api\/admin\/articles\/(\d+)\/photos\/([1-6])\/cutout$/))) {
    const id = Number(m[1]);
    const pos = Number(m[2]);
    const photo = await env.DB.prepare('SELECT * FROM photos WHERE article_id = ? AND position = ?').bind(id, pos).first();
    if (!photo) throw new HttpError(404, 'Photo introuvable');
    const body = await readJson(request).catch(() => ({}));
    const action = String(body.action || 'make');
    const setState = (state) => env.DB.prepare('UPDATE photos SET cut_state = ? WHERE article_id = ? AND position = ?').bind(state, id, pos).run();

    if (action === 'make' || action === 'trim') {
      const dry = url.searchParams.get('dry') === '1';
      // trim : resserre le cadrage autour du vêtement (boîte calculée par le client sur le détourage)
      const box = action === 'trim' ? cleanBox(body.box) : null;
      let cut;
      if (action === 'trim' && !dry) {
        if (!photo.key_cut_web) throw new HttpError(400, 'Pas encore de détourage pour cette photo');
        const stored = await env.PHOTOS.get(photo.key_cut_web);
        if (!stored) throw new HttpError(404, 'Détourage introuvable');
        cut = await trimCut(env, await stored.arrayBuffer(), box);
      } else {
        cut = await cutoutPhoto(env, photo, { thumb: !dry && !box });
        if (box) cut = await trimCut(env, cut.web, box, { thumb: !dry });
      }
      if (dry) return new Response(cut.web, { headers: { 'Content-Type': 'image/webp', 'Cache-Control': 'no-store' } });
      const folder = photo.key_web.slice(0, photo.key_web.lastIndexOf('/'));
      const keyCutWeb = `${folder}/cut-web.webp`;
      const keyCutThumb = `${folder}/cut-thumb.webp`;
      await Promise.all([
        env.PHOTOS.put(keyCutWeb, cut.web, { httpMetadata: { contentType: 'image/webp' } }),
        env.PHOTOS.put(keyCutThumb, cut.thumb, { httpMetadata: { contentType: 'image/webp' } }),
      ]);
      // Le nom du fichier ne change pas : un paramètre de version évite l'ancienne image en cache
      // Recadrage seul : on garde l'état choisi (vérifié, refusé…) ; nouveau détourage : affiché automatiquement
      const state = action === 'trim' && photo.cut_state ? photo.cut_state : 'auto';
      await env.DB.prepare(
        "UPDATE photos SET key_cut_web = ?, key_cut_thumb = ?, cut_state = ?, cut_at = ?, cut_level = ? WHERE article_id = ? AND position = ?"
      ).bind(keyCutWeb, keyCutThumb, state, String(Date.now()), action === 'trim' && photo.cut_level ? photo.cut_level : 'fort', id, pos).run();
      await deleteKeys(env, [photo.key_cut_web, photo.key_cut_thumb].filter((k) => k && k !== keyCutWeb && k !== keyCutThumb));
    } else if (action === 'upload') {
      // Détourage plus doux calculé par le formulaire (à partir du détourage fort), fichiers déjà envoyés
      const ext = String(body.ext || '');
      const level = String(body.level || '');
      if (!['webp', 'png'].includes(ext)) throw new HttpError(400, 'Format invalide');
      if (!CUT_LEVELS.includes(level)) throw new HttpError(400, 'Force invalide');
      const folder = photo.key_web.slice(0, photo.key_web.lastIndexOf('/'));
      const keyCutWeb = `${folder}/cut-web.${ext}`;
      const keyCutThumb = `${folder}/cut-thumb.${ext}`;
      for (const k of [keyCutWeb, keyCutThumb]) if (!(await env.PHOTOS.head(k))) throw new HttpError(400, `Fichier non reçu : ${k}`);
      await env.DB.prepare(
        "UPDATE photos SET key_cut_web = ?, key_cut_thumb = ?, cut_state = 'ok', cut_at = ?, cut_level = ? WHERE article_id = ? AND position = ?"
      ).bind(keyCutWeb, keyCutThumb, String(Date.now()), level, id, pos).run();
      await deleteKeys(env, [photo.key_cut_web, photo.key_cut_thumb].filter((k) => k && k !== keyCutWeb && k !== keyCutThumb));
    } else if (action === 'auto') {
      // Remettre dans « À vérifier » (même image)
      if (!photo.key_cut_web) throw new HttpError(400, 'Pas encore de détourage pour cette photo');
      await setState('auto');
    } else if (action === 'ok' || action === 'on') {
      if (!photo.key_cut_web) throw new HttpError(400, 'Pas encore de détourage pour cette photo');
      await setState('ok');
    } else if (action === 'off') {
      await setState('off');
    } else if (action === 'native') {
      await setState('native');
    } else {
      throw new HttpError(400, 'Action inconnue');
    }
    await env.DB.prepare("UPDATE articles SET updated_at = datetime('now') WHERE id = ?").bind(id).run();
    return json({ article: await getArticle(env, url, id, { admin: true }) });
  }

  // Lecture de l'étiquette enregistrée par l'IA : POST /api/admin/articles/:id/tag/read[?model=…]
  if (method === 'POST' && (m = path.match(/^\/api\/admin\/articles\/(\d+)\/tag\/read$/))) {
    const id = Number(m[1]);
    const a = await env.DB.prepare('SELECT tag_original, tag_web FROM articles WHERE id = ?').bind(id).first();
    if (!a) throw new HttpError(404, 'Article introuvable');
    if (!a.tag_web) throw new HttpError(400, 'Pas de photo d\'étiquette');
    // Version web (2000 px max) : assez nette pour lire, assez légère pour l'IA
    const key = a.tag_web;
    const obj = await env.PHOTOS.get(key);
    if (!obj) throw new HttpError(404, 'Photo introuvable');
    const bytes = new Uint8Array(await obj.arrayBuffer());
    const type = obj.httpMetadata?.contentType || 'image/jpeg';
    const model = url.searchParams.get('model') || DEFAULT_OCR_MODEL;
    const engine = url.searchParams.get('engine') || (env.GOOGLE_VISION_KEY ? 'google' : 'ai');
    try {
      if (engine === 'google') {
        if (!env.GOOGLE_VISION_KEY) throw new HttpError(400, 'Clé Google Vision non configurée');
        const used = await ocrUsage(env, 'google');
        const limit = googleLimit(env);
        let reason;
        if (used >= limit) {
          reason = `limite mensuelle Google atteinte (${used}/${limit}) : lecture par l'IA Cloudflare, gratuite`;
        } else {
          try {
            // Compté avant l'appel : même une requête qui échoue chez Google est comptée
            await countOcr(env, 'google');
            return json({ ...(await readLabelWithGoogle(env, bytes)), usage_month: { used: used + 1, limit } });
          } catch (err) {
            reason = String(err.message || err);
          }
        }
        // Secours : IA Cloudflare (quota, clé, limite atteinte…)
        if (!env.AI) throw new HttpError(503, reason);
        const out = await readLabelWithAI(env, bytes, type, model);
        await countOcr(env, 'ai');
        return json({ ...out, fallback: reason, usage_month: { used, limit } });
      }
      const out = await readLabelWithAI(env, bytes, type, model);
      await countOcr(env, 'ai');
      return json(out);
    } catch (err) {
      if (err instanceof HttpError) throw err;
      throw new HttpError(502, 'Lecture IA impossible : ' + (err && err.message || err));
    }
  }

  // Photo de l'étiquette
  if ((m = path.match(/^\/api\/admin\/articles\/(\d+)\/tag$/))) {
    const id = Number(m[1]);
    await assertArticle(env, id);
    const old = await env.DB.prepare('SELECT tag_original, tag_web, tag_thumb FROM articles WHERE id = ?').bind(id).first();
    if (method === 'DELETE') {
      await env.DB.prepare("UPDATE articles SET tag_original = NULL, tag_web = NULL, tag_thumb = NULL, tag_name = NULL, updated_at = datetime('now') WHERE id = ?").bind(id).run();
      await deleteKeys(env, tagKeys(old));
      return json({ article: await getArticle(env, url, id, { admin: true }) });
    }
    if (method === 'POST') {
      const body = await readJson(request);
      const { keyOriginal, keyWeb, keyThumb } = await resolveUploadedKeys(env, body, id, 't');
      const name = body.original_name ? String(body.original_name).slice(0, 300) : null;
      await env.DB.prepare(
        "UPDATE articles SET tag_original = ?, tag_web = ?, tag_thumb = ?, tag_name = ?, updated_at = datetime('now') WHERE id = ?"
      ).bind(keyOriginal, keyWeb, keyThumb, name, id).run();
      const keep = new Set([keyOriginal, keyWeb, keyThumb]);
      await deleteKeys(env, tagKeys(old).filter((k) => !keep.has(k)));
      return json({ article: await getArticle(env, url, id, { admin: true }) });
    }
  }

  // Compteur de lectures du mois
  if (method === 'GET' && path === '/api/admin/ocr-usage') {
    return json({ month: monthKey(), google: await ocrUsage(env, 'google'), ai: await ocrUsage(env, 'ai'), google_limit: googleLimit(env), google_enabled: !!env.GOOGLE_VISION_KEY });
  }

  // Tables de correspondance (gamme, saison, type)
  if (method === 'GET' && path === '/api/admin/refs') return json(await getRefs(env));
  if (method === 'PUT' && (m = path.match(/^\/api\/admin\/refs\/(gamme|saison|type)$/))) {
    const kind = m[1];
    const body = await readJson(request);
    if (!Array.isArray(body.rows)) throw new HttpError(400, 'Liste de lignes attendue');
    const rows = [];
    const seen = new Set();
    for (const r of body.rows) {
      const code = String(r.code ?? '').trim().toUpperCase().slice(0, 5);
      const ad = kind === 'saison' ? String(r.ad ?? '').trim().slice(0, 4) : '';
      const label = String(r.label ?? '').trim().slice(0, 300);
      if (!code) continue;
      if (kind === 'saison' && !/^\d{4}$/.test(ad)) throw new HttpError(400, `Année AD invalide pour la lettre ${code}`);
      const k = code + '|' + ad;
      if (seen.has(k)) throw new HttpError(400, `Doublon : ${code}${ad ? ' ' + ad : ''}`);
      seen.add(k);
      rows.push({ kind, code, ad, label });
    }
    const stmts = [env.DB.prepare('DELETE FROM refs WHERE kind = ?').bind(kind)];
    if (rows.length) stmts.push(env.DB.prepare(insertRefsSql(rows)));
    await env.DB.batch(stmts);
    return json(await getRefs(env));
  }

  throw new HttpError(404, 'Route d\'administration introuvable');
}

// ---------- Données ----------

async function listArticles(env, url, { admin }) {
  const [articles, photos] = await Promise.all([
    env.DB.prepare('SELECT * FROM articles ORDER BY id DESC').all(),
    env.DB.prepare('SELECT * FROM photos').all(),
  ]);
  const originalToken = admin ? await originalsToken(env) : '';
  const byArticle = new Map();
  for (const p of photos.results) {
    if (!byArticle.has(p.article_id)) byArticle.set(p.article_id, []);
    byArticle.get(p.article_id).push(p);
  }
  return articles.results.map((a) => formatArticle(env, url, a, byArticle.get(a.id) || [], admin, originalToken));
}

async function getArticle(env, url, id, { admin }) {
  const a = await env.DB.prepare('SELECT * FROM articles WHERE id = ?').bind(id).first();
  if (!a) return null;
  const { results } = await env.DB.prepare('SELECT * FROM photos WHERE article_id = ?').bind(id).all();
  return formatArticle(env, url, a, results, admin, admin ? await originalsToken(env) : '');
}

// Format compatible avec l'ancien site (pic_1 … pic_6, front = 'Y' / 'N')
function formatArticle(env, url, a, photos, admin, originalToken) {
  // Les originaux ne s'ouvrent qu'avec le jeton donné à l'admin
  const adminUrl = (key) => imageUrl(env, url, key) + (ORIGINAL_RE.test(key) ? `?k=${originalToken}` : '');
  const out = { id: a.id };
  for (const f of FIELDS) out[f] = a[f] ?? '';
  out.front = a.front ? 'Y' : 'N';
  out.created_at = a.created_at;
  out.updated_at = a.updated_at;
  if (admin) {
    out.legacy_id = a.legacy_id;
    if (a.tag_web) {
      out.tag_url = adminUrl(a.tag_web);
      out.tag_thumb = adminUrl(a.tag_thumb || a.tag_web);
      out.tag_original = adminUrl(a.tag_original || a.tag_web);
    }
  }
  const sorted = [...photos].sort((x, y) => x.position - y.position);
  for (const p of sorted) {
    // SHOW_CUTOUTS = "0" (wrangler.toml) : le site affiche les photos d'origine, les détourages restent enregistrés
    const cut = env.SHOW_CUTOUTS !== '0' && CUT_SHOWN.has(p.cut_state) && p.key_cut_web;
    const v = cut && p.cut_at ? `?v=${p.cut_at}` : '';
    out[`pic_${p.position}`] = imageUrl(env, url, cut ? p.key_cut_web : p.key_web) + v;
    out[`thumb_${p.position}`] = imageUrl(env, url, cut ? (p.key_cut_thumb || p.key_cut_web) : p.key_thumb) + v;
    if (admin) {
      out[`cut_state_${p.position}`] = p.cut_state || '';
      out[`cut_level_${p.position}`] = p.key_cut_web ? (p.cut_level || 'fort') : '';
      out[`plain_${p.position}`] = imageUrl(env, url, p.key_web);
      out[`plain_thumb_${p.position}`] = imageUrl(env, url, p.key_thumb);
      if (p.key_cut_web) {
        const cv = p.cut_at ? `?v=${p.cut_at}` : '';
        out[`cut_${p.position}`] = imageUrl(env, url, p.key_cut_web) + cv;
        out[`cut_thumb_${p.position}`] = imageUrl(env, url, p.key_cut_thumb || p.key_cut_web) + cv;
      }
      out[`original_${p.position}`] = adminUrl(p.key_original);
      out[`original_name_${p.position}`] = p.original_name;
      out[`original_size_${p.position}`] = p.original_size;
    }
  }
  return out;
}

function imageUrl(env, url, key) {
  const base = (env.PUBLIC_PHOTOS_URL || `${url.origin}/img`).replace(/\/+$/, '');
  return `${base}/${key.split('/').map(encodeURIComponent).join('/')}`;
}

function cleanArticle(body) {
  if (!body || typeof body !== 'object') throw new HttpError(400, 'Données invalides');
  const out = {};
  for (const f of FIELDS) {
    const v = body[f];
    out[f] = v == null ? null : String(v).trim().slice(0, MAX_FIELD_LENGTH) || null;
  }
  out.front = isYes(body.front) ? 1 : 0;
  return out;
}

export function isYes(v) {
  if (v === true || v === 1) return true;
  return ['y', 'yes', 'oui', 'true', '1', 'vrai'].includes(String(v ?? '').trim().toLowerCase());
}

async function assertArticle(env, id) {
  const row = await env.DB.prepare('SELECT id FROM articles WHERE id = ?').bind(id).first();
  if (!row) throw new HttpError(404, 'Article introuvable');
}

async function resolveUploadedKeys(env, body, id, slot) {
  const folder = String(body.folder || '');
  const fm = folder.match(FOLDER_RE);
  if (!fm || Number(fm[1]) !== id || fm[2] !== slot) throw new HttpError(400, 'Dossier de photo invalide');
  const ext = (v) => {
    if (v == null || v === '') return null;
    const e = String(v).toLowerCase();
    if (!EXT_RE.test(e)) throw new HttpError(400, 'Extension invalide');
    return e;
  };
  const origExt = ext(body.original_ext);
  if (!origExt) throw new HttpError(400, 'Original manquant');
  const keyOriginal = `${folder}/original.${origExt}`;
  const webExt = ext(body.web_ext);
  const thumbExt = ext(body.thumb_ext);
  const keyWeb = webExt ? `${folder}/web.${webExt}` : keyOriginal;
  const keyThumb = thumbExt ? `${folder}/thumb.${thumbExt}` : keyWeb;
  for (const k of new Set([keyOriginal, keyWeb, keyThumb])) {
    if (!(await env.PHOTOS.head(k))) throw new HttpError(400, `Fichier non reçu : ${k}`);
  }
  return { keyOriginal, keyWeb, keyThumb };
}

function tagKeys(a) {
  return a ? [...new Set([a.tag_original, a.tag_web, a.tag_thumb].filter(Boolean))] : [];
}

// Une seule requête SQL (le plan gratuit limite le nombre de requêtes par appel)
function insertRefsSql(rows) {
  const q = (v) => `'${String(v ?? '').replace(/'/g, "''")}'`;
  return 'INSERT INTO refs (kind, code, ad, label) VALUES ' + rows.map((r) => `(${q(r.kind)}, ${q(r.code)}, ${q(r.ad || '')}, ${q(r.label)})`).join(', ');
}

async function getRefs(env) {
  const { results } = await env.DB.prepare('SELECT kind, code, ad, label FROM refs ORDER BY kind, ad, code').all();
  const out = { gamme: [], saison: [], type: [] };
  for (const r of results) out[r.kind]?.push(r.kind === 'saison' ? { code: r.code, ad: r.ad, label: r.label } : { code: r.code, label: r.label });
  return out;
}

function photoKeys(p) {
  return [...new Set([p.key_original, p.key_web, p.key_thumb, p.key_cut_web, p.key_cut_thumb].filter(Boolean))];
}

// ---------- Détourage (Cloudflare Images : segment=foreground, modèle BiRefNet) ----------
// Gratuit jusqu'à 5 000 transformations par mois. Le Worker ne décode rien lui-même (plan gratuit : 10 ms de calcul).
const CUT_SOURCE_EXT = /\.(jpe?g|png|webp)$/i;

// Boîte {x0, y0, x1, y1} en fractions (0 à 1) de l'image détourée
function cleanBox(b) {
  const v = b && ['x0', 'y0', 'x1', 'y1'].map((k) => Number(b[k]));
  if (!v || v.some((n) => !Number.isFinite(n) || n < 0 || n > 1) || v[2] - v[0] < 0.05 || v[3] - v[1] < 0.05) {
    throw new HttpError(400, 'Cadrage invalide');
  }
  return { x0: v[0], y0: v[1], x1: v[2], y1: v[3] };
}

async function trimCut(env, webBytes, box, { thumb = true } = {}) {
  const info = await env.IMAGES.info(new Blob([webBytes]).stream());
  const W = info.width, H = info.height;
  const trim = {
    top: Math.round(box.y0 * H), left: Math.round(box.x0 * W),
    bottom: Math.round((1 - box.y1) * H), right: Math.round((1 - box.x1) * W),
  };
  let web;
  try {
    const res = (await env.IMAGES.input(new Blob([webBytes]).stream())
      .transform({ trim })
      .output({ format: 'image/webp', quality: 90 })).response();
    if (!res.ok) throw new Error(`Images ${res.status}`);
    web = await res.arrayBuffer();
  } catch (err) {
    throw new HttpError(502, `Recadrage impossible : ${err.message || err}`);
  }
  if (!thumb) return { web };
  return { web, thumb: await makeCutThumb(env, web) };
}

async function makeCutThumb(env, web) {
  const t = (await env.IMAGES.input(new Blob([web]).stream())
    .transform({ width: CUT_THUMB_SIZE, height: CUT_THUMB_SIZE, fit: 'scale-down' })
    .output({ format: 'image/webp', quality: 85 })).response();
  return t.arrayBuffer();
}

async function cutoutPhoto(env, photo, { thumb = true } = {}) {
  if (!env.IMAGES) throw new HttpError(500, 'Détourage non configuré (binding IMAGES manquant)');
  // Source : la photo d'origine en pleine qualité si son format est lisible, sinon la version web
  const sourceKey = CUT_SOURCE_EXT.test(photo.key_original) ? photo.key_original : photo.key_web;
  const source = await env.PHOTOS.get(sourceKey);
  if (!source) throw new HttpError(404, 'Photo d\'origine introuvable');
  let web;
  try {
    const res = (await env.IMAGES.input(source.body)
      .transform({ segment: 'foreground', width: CUT_SIZE, height: CUT_SIZE, fit: 'scale-down' })
      .output({ format: 'image/webp', quality: 90 })).response();
    if (!res.ok) throw new Error(`Images ${res.status}`);
    web = await res.arrayBuffer();
  } catch (err) {
    throw new HttpError(502, `Détourage impossible : ${err.message || err}`);
  }
  if (!thumb) return { web };
  return { web, thumb: await makeCutThumb(env, web) };
}

async function deleteKeys(env, keys) {
  if (keys.length) await env.PHOTOS.delete(keys);
}

// ---------- Images ----------

const ORIGINAL_RE = /\/original\.[a-z]+$/;

// Jeton des photos d'origine, dérivé du mot de passe : elles peuvent contenir le lieu de prise de vue
async function originalsToken(env) {
  if (!env.ADMIN_PASSWORD) return '';
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey('raw', enc.encode(env.ADMIN_PASSWORD), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return Buffer.from(await crypto.subtle.sign('HMAC', key, enc.encode('photos-originales'))).toString('hex').slice(0, 40);
}

async function canSeeOriginal(env, key, token) {
  if (token && env.ADMIN_PASSWORD && await safeEqual(token, await originalsToken(env))) return true;
  // Sans version web (format non lu par le navigateur), l'original est la photo affichée sur le site
  return !!(await env.DB.prepare('SELECT 1 AS ok FROM photos WHERE key_original = ? AND (key_web = key_original OR key_thumb = key_original)').bind(key).first());
}

async function serveImage(request, env, key, token) {
  if (!BLOB_KEY_RE.test(key)) throw new HttpError(404, 'Image introuvable');
  if (ORIGINAL_RE.test(key) && !(await canSeeOriginal(env, key, token))) throw new HttpError(404, 'Image introuvable');
  const object = await env.PHOTOS.get(key, { onlyIf: request.headers });
  if (!object) throw new HttpError(404, 'Image introuvable');
  const headers = new Headers();
  object.writeHttpMetadata(headers);
  headers.set('ETag', object.httpEtag);
  headers.set('Cache-Control', `${token ? 'private' : 'public'}, max-age=31536000, immutable`);
  headers.set('Access-Control-Allow-Origin', '*');
  if (!('body' in object) || !object.body) return new Response(null, { status: 304, headers });
  return new Response(request.method === 'HEAD' ? null : object.body, { headers });
}

// ---------- Utilitaires ----------

async function requireAdmin(request, env) {
  if (!env.ADMIN_PASSWORD) throw new HttpError(500, 'Le mot de passe administrateur n\'est pas configuré (ADMIN_PASSWORD)');
  const header = request.headers.get('Authorization') || '';
  let given = header.startsWith('Bearer ') ? header.slice(7) : '';
  try { given = decodeURIComponent(given); } catch { /* laisser tel quel */ }
  if (!given || !(await safeEqual(given, env.ADMIN_PASSWORD))) {
    throw new HttpError(401, 'Mot de passe incorrect');
  }
}

async function safeEqual(a, b) {
  const enc = new TextEncoder();
  const [ha, hb] = await Promise.all([a, b].map((s) => crypto.subtle.digest('SHA-256', enc.encode(s))));
  const x = new Uint8Array(ha);
  const y = new Uint8Array(hb);
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x[i] ^ y[i];
  return diff === 0;
}

async function readJson(request) {
  try {
    return await request.json();
  } catch {
    throw new HttpError(400, 'JSON invalide');
  }
}

function publicCors(env) {
  return {
    'Access-Control-Allow-Origin': env.ALLOWED_ORIGIN || '*',
    'Access-Control-Allow-Methods': 'GET, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
  };
}

function json(data, status = 200, headers = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...headers },
  });
}
