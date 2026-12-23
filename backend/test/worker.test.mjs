import { test } from 'node:test';
import assert from 'node:assert/strict';
import worker from '../src/index.js';
import { makeEnv } from './mocks.mjs';

const BASE = 'https://api.example.test';
const PWD = 'motdepasse-test';

function call(env, method, path, { json, body, headers = {}, auth = true } = {}) {
  const h = new Headers(headers);
  if (auth) h.set('Authorization', 'Bearer ' + encodeURIComponent(auth === true ? PWD : auth));
  let b = body;
  if (json !== undefined) { h.set('Content-Type', 'application/json'); b = JSON.stringify(json); }
  if (b && !h.has('Content-Length')) h.set('Content-Length', String(typeof b === 'string' ? Buffer.byteLength(b) : b.length));
  return worker.fetch(new Request(BASE + path, { method, headers: h, body: b }), env, {});
}

async function uploadPhoto(env, id, pos, { web = true, thumb = true, tag = 'aaaa' } = {}) {
  const folder = `a/${id}/${pos}-${tag}bbbbcccc`;
  const original = Buffer.from(`ORIGINAL-${id}-${pos}-${tag}`.repeat(50));
  let r = await call(env, 'PUT', `/api/admin/blobs/${folder}/original.jpg`, { body: original, headers: { 'Content-Type': 'image/jpeg' } });
  assert.equal(r.status, 201, await r.clone().text());
  const payload = { folder, original_ext: 'jpg', original_name: 'IMG_0001.jpg', original_size: original.length };
  if (web) {
    r = await call(env, 'PUT', `/api/admin/blobs/${folder}/web.webp`, { body: Buffer.from('WEB'), headers: { 'Content-Type': 'image/webp' } });
    assert.equal(r.status, 201);
    payload.web_ext = 'webp';
  }
  if (thumb) {
    r = await call(env, 'PUT', `/api/admin/blobs/${folder}/thumb.webp`, { body: Buffer.from('THUMB'), headers: { 'Content-Type': 'image/webp' } });
    assert.equal(r.status, 201);
    payload.thumb_ext = 'webp';
  }
  r = await call(env, 'POST', `/api/admin/articles/${id}/photos/${pos}`, { json: payload });
  assert.equal(r.status, 200, await r.clone().text());
  return { folder, article: (await r.json()).article };
}

async function createArticle(env, data = {}) {
  const r = await call(env, 'POST', '/api/admin/articles', { json: { code: 'CDG-001', name: 'Veste', gamme: 'Homme Plus', saison: 'AW1998', front: 'Y', ...data } });
  assert.equal(r.status, 201, await r.clone().text());
  return (await r.json()).article;
}

test('les routes admin exigent le bon mot de passe', async () => {
  const env = makeEnv();
  assert.equal((await call(env, 'GET', '/api/admin/check', { auth: false })).status, 401);
  assert.equal((await call(env, 'GET', '/api/admin/check', { auth: 'mauvais' })).status, 401);
  assert.equal((await call(env, 'GET', '/api/admin/check')).status, 200);
  assert.equal((await call(env, 'POST', '/api/admin/articles', { auth: false, json: { name: 'x' } })).status, 401);
  // Mot de passe avec accents
  const env2 = makeEnv({ ADMIN_PASSWORD: 'Garçons été 1998' });
  assert.equal((await call(env2, 'GET', '/api/admin/check', { auth: 'Garçons été 1998' })).status, 200);
});

test('sans mot de passe configuré, l\'admin est fermée', async () => {
  const env = makeEnv({ ADMIN_PASSWORD: '' });
  assert.equal((await call(env, 'GET', '/api/admin/check')).status, 500);
});

test('créer, lire, modifier un article (format compatible avec le site)', async () => {
  const env = makeEnv();
  const a = await createArticle(env, { name: '  Veste <b>laine</b>  ', legacy_id: 'X1' });
  assert.equal(a.name, 'Veste <b>laine</b>');
  assert.equal(a.front, 'Y');
  assert.equal(a.legacy_id, 'X1');

  let r = await call(env, 'GET', '/api/articles', { auth: false });
  assert.equal(r.status, 200);
  assert.equal(r.headers.get('Access-Control-Allow-Origin'), '*');
  const { articles } = await r.json();
  assert.equal(articles.length, 1);
  assert.equal(articles[0].code, 'CDG-001');
  assert.equal(articles[0].legacy_id, undefined, 'legacy_id ne doit pas être public');

  r = await call(env, 'PUT', `/api/admin/articles/${a.id}`, { json: { code: 'CDG-002', name: 'Pantalon', front: false } });
  const updated = (await r.json()).article;
  assert.equal(updated.code, 'CDG-002');
  assert.equal(updated.front, 'N');
  assert.equal(updated.gamme, '', 'les champs absents sont vidés');

  assert.equal((await call(env, 'GET', `/api/articles/${a.id}`, { auth: false })).status, 200);
  assert.equal((await call(env, 'GET', '/api/articles/999', { auth: false })).status, 404);
  assert.equal((await call(env, 'PUT', '/api/admin/articles/999', { json: { name: 'x' } })).status, 404);
});

test('le doublon de legacy_id est refusé (migration relançable)', async () => {
  const env = makeEnv();
  await createArticle(env, { legacy_id: 'L1' });
  const r = await call(env, 'POST', '/api/admin/articles', { json: { name: 'bis', legacy_id: 'L1' } });
  assert.equal(r.status, 409);
});

test('envoi de photo : 3 versions, l\'original n\'est pas exposé publiquement', async () => {
  const env = makeEnv();
  const a = await createArticle(env);
  const { folder, article } = await uploadPhoto(env, a.id, 1);
  assert.equal(article.pic_1, `${BASE}/img/${folder}/web.webp`);
  assert.equal(article.thumb_1, `${BASE}/img/${folder}/thumb.webp`);
  assert.match(article.original_1, new RegExp(`^${BASE}/img/${folder}/original\\.jpg\\?k=[0-9a-f]{40}$`));
  assert.equal(article.original_name_1, 'IMG_0001.jpg');

  const pub = (await (await call(env, 'GET', '/api/articles', { auth: false })).json()).articles[0];
  assert.equal(pub.pic_1, article.pic_1);
  assert.equal(pub.thumb_1, article.thumb_1);
  assert.equal(pub.original_1, undefined);
  assert.equal(pub.pic_2, undefined);

  // L'adresse de l'original se devine à partir de la photo publique : sans le jeton de l'admin, elle est refusée
  const get = (path) => call(env, 'GET', path, { auth: false });
  assert.equal((await get(`/img/${folder}/original.jpg`)).status, 404);
  assert.equal((await get(`/img/${folder}/original.jpg?k=${'0'.repeat(40)}`)).status, 404);
  const own = await get(article.original_1.slice(BASE.length));
  assert.equal(own.status, 200);
  assert.match(own.headers.get('Cache-Control'), /private/);
});

test('les images sont servies avec cache et ETag', async () => {
  const env = makeEnv();
  const a = await createArticle(env);
  const { folder } = await uploadPhoto(env, a.id, 1);
  let r = await call(env, 'GET', `/img/${folder}/web.webp`, { auth: false });
  assert.equal(r.status, 200);
  assert.equal(r.headers.get('Content-Type'), 'image/webp');
  assert.match(r.headers.get('Cache-Control'), /immutable/);
  assert.equal(await r.text(), 'WEB');
  const etag = r.headers.get('ETag');
  r = await call(env, 'GET', `/img/${folder}/web.webp`, { auth: false, headers: { 'If-None-Match': etag } });
  assert.equal(r.status, 304);
  assert.equal((await call(env, 'GET', `/img/a/1/1-zzzzzzzz/web.webp`, { auth: false })).status, 404);
  assert.equal((await call(env, 'GET', `/img/..%2F..%2Fsecret`, { auth: false })).status, 404);
});

test('PUBLIC_PHOTOS_URL change l\'adresse des images', async () => {
  const env = makeEnv({ PUBLIC_PHOTOS_URL: 'https://photos.exemple.fr/' });
  const a = await createArticle(env);
  const { folder, article } = await uploadPhoto(env, a.id, 2);
  assert.equal(article.pic_2, `https://photos.exemple.fr/${folder}/web.webp`);
});

test('les clés de fichiers invalides ou étrangères sont refusées', async () => {
  const env = makeEnv();
  const a = await createArticle(env);
  const bad = [
    `/api/admin/blobs/a/${a.id}/7-aaaaaaaa/original.jpg`,           // position hors 1-6
    `/api/admin/blobs/a/${a.id}/1-aaaaaaaa/original.exe`,           // extension
    `/api/admin/blobs/a/${a.id}/1-aaaaaaaa/../../x.jpg`,            // traversée
    `/api/admin/blobs/autre/chose.jpg`,
  ];
  for (const p of bad) {
    const r = await call(env, 'PUT', p, { body: Buffer.from('x') });
    assert.equal(r.status, 400, p);
  }
  const r = await call(env, 'PUT', '/api/admin/blobs/a/999/1-aaaaaaaa/original.jpg', { body: Buffer.from('x') });
  assert.equal(r.status, 404);
  assert.equal(env.PHOTOS.map.size, 0);
});

test('l\'enregistrement d\'une photo vérifie que les fichiers ont bien été reçus', async () => {
  const env = makeEnv();
  const a = await createArticle(env);
  let r = await call(env, 'POST', `/api/admin/articles/${a.id}/photos/1`, { json: { folder: `a/${a.id}/1-aaaaaaaa`, original_ext: 'jpg' } });
  assert.equal(r.status, 400);
  // dossier d'un autre article / d'une autre position
  r = await call(env, 'POST', `/api/admin/articles/${a.id}/photos/1`, { json: { folder: `a/${a.id}/2-aaaaaaaa`, original_ext: 'jpg' } });
  assert.equal(r.status, 400);
});

test('sans versions web, l\'original est utilisé partout', async () => {
  const env = makeEnv();
  const a = await createArticle(env);
  const { folder, article } = await uploadPhoto(env, a.id, 1, { web: false, thumb: false });
  assert.equal(article.pic_1, `${BASE}/img/${folder}/original.jpg`);
  assert.equal(article.thumb_1, article.pic_1);
  assert.equal((await call(env, 'GET', `/img/${folder}/original.jpg`, { auth: false })).status, 200); // c'est la photo du site
});

test('remplacer une photo supprime les anciens fichiers', async () => {
  const env = makeEnv();
  const a = await createArticle(env);
  const first = await uploadPhoto(env, a.id, 1, { tag: 'aaaa' });
  assert.equal(env.PHOTOS.map.size, 3);
  const second = await uploadPhoto(env, a.id, 1, { tag: 'dddd' });
  assert.equal(env.PHOTOS.map.size, 3);
  assert.ok(![...env.PHOTOS.map.keys()].some((k) => k.startsWith(first.folder)));
  assert.ok([...env.PHOTOS.map.keys()].every((k) => k.startsWith(second.folder)));
});

test('échanger deux photos, y compris avec un emplacement vide', async () => {
  const env = makeEnv();
  const a = await createArticle(env);
  const p1 = await uploadPhoto(env, a.id, 1, { tag: 'aaaa' });
  const p2 = await uploadPhoto(env, a.id, 2, { tag: 'dddd' });
  let r = await call(env, 'POST', `/api/admin/articles/${a.id}/photos/swap`, { json: { from: 1, to: 2 } });
  let art = (await r.json()).article;
  assert.equal(art.pic_1, p2.article.pic_2);
  assert.equal(art.pic_2, p1.article.pic_1);
  r = await call(env, 'POST', `/api/admin/articles/${a.id}/photos/swap`, { json: { from: 2, to: 3 } });
  art = (await r.json()).article;
  assert.equal(art.pic_2, undefined);
  assert.equal(art.pic_3, p1.article.pic_1);
  assert.equal((await call(env, 'POST', `/api/admin/articles/${a.id}/photos/swap`, { json: { from: 1, to: 9 } })).status, 400);
});

test('supprimer une photo puis l\'article efface tout dans R2', async () => {
  const env = makeEnv();
  const a = await createArticle(env);
  await uploadPhoto(env, a.id, 1, { tag: 'aaaa' });
  await uploadPhoto(env, a.id, 2, { tag: 'dddd' });
  assert.equal(env.PHOTOS.map.size, 6);
  let r = await call(env, 'DELETE', `/api/admin/articles/${a.id}/photos/1`);
  assert.equal(r.status, 200);
  assert.equal(env.PHOTOS.map.size, 3);
  assert.equal((await call(env, 'DELETE', `/api/admin/articles/${a.id}/photos/1`)).status, 404);
  r = await call(env, 'DELETE', `/api/admin/articles/${a.id}`);
  assert.equal(r.status, 200);
  assert.equal(env.PHOTOS.map.size, 0);
  assert.equal(env.DB.raw.prepare('SELECT COUNT(*) n FROM photos').get().n, 0);
  assert.equal((await (await call(env, 'GET', '/api/articles', { auth: false })).json()).articles.length, 0);
});

test('la page /admin est servie et / y redirige', async () => {
  const env = makeEnv();
  let r = await call(env, 'GET', '/admin', { auth: false });
  assert.equal(r.status, 200);
  assert.match(r.headers.get('Content-Type'), /text\/html/);
  assert.match(await r.text(), /COMMEdesARCHIVES/);
  r = await call(env, 'GET', '/', { auth: false });
  assert.equal(r.status, 302);
  assert.equal((await call(env, 'GET', '/inconnu', { auth: false })).status, 404);
});

test('une base créée avant l\'ajout de pic_tag / verif est mise à jour automatiquement', async () => {
  const env = makeEnv();
  env.DB.raw.exec(`CREATE TABLE articles (id INTEGER PRIMARY KEY AUTOINCREMENT, code TEXT, name TEXT, gamme TEXT, saison TEXT,
    type TEXT, num TEXT, collab TEXT, material TEXT, color TEXT, ad TEXT, ocr TEXT, front INTEGER NOT NULL DEFAULT 0,
    legacy_id TEXT, created_at TEXT NOT NULL DEFAULT (datetime('now')), updated_at TEXT NOT NULL DEFAULT (datetime('now')))`);
  env.DB.raw.exec("INSERT INTO articles (code) VALUES ('ANCIEN')");
  const a = await createArticle(env, { verif: 'Y' });
  assert.equal(a.verif, 'Y');
  const { articles } = await (await call(env, 'GET', '/api/articles', { auth: false })).json();
  assert.equal(articles.find((x) => x.code === 'ANCIEN').verif, '');
  const h = await (await call(env, 'GET', '/api/health', { auth: false })).json();
  assert.equal(h.version, 9);
});

test('les tables de correspondance sont pré-remplies et modifiables', async () => {
  const env = makeEnv();
  let refs = await (await call(env, 'GET', '/api/admin/refs')).json();
  assert.equal(refs.gamme.length, 21);
  assert.equal(refs.saison.length, 80);
  assert.equal(refs.type.length, 11);
  assert.deepEqual(refs.saison.find((r) => r.code === 'E' && r.ad === '2001'), { code: 'E', ad: '2001', label: '2002 S/S' });
  assert.equal(refs.gamme.find((r) => r.code === 'H').label, 'COMME des GARÇONS HOMME');
  assert.equal((await call(env, 'GET', '/api/admin/refs', { auth: false })).status, 401);

  const types = [...refs.type, { code: 'x', label: "Chapeau d'été" }];
  let r = await call(env, 'PUT', '/api/admin/refs/type', { json: { rows: types } });
  assert.equal(r.status, 200);
  refs = await r.json();
  assert.equal(refs.type.length, 12);
  assert.equal(refs.type.find((t) => t.code === 'X').label, "Chapeau d'été");
  r = await call(env, 'PUT', '/api/admin/refs/saison', { json: { rows: [{ code: 'A', ad: '20xx', label: 'x' }] } });
  assert.equal(r.status, 400);
  r = await call(env, 'PUT', '/api/admin/refs/type', { json: { rows: [{ code: 'T', label: 'a' }, { code: 't', label: 'b' }] } });
  assert.equal(r.status, 400);
  // une base déjà remplie n'est pas ré-initialisée
  assert.equal((await (await call(env, 'GET', '/api/admin/refs')).json()).type.length, 12);
});

test('photo de l\'étiquette : envoi, remplacement, privée, supprimée avec l\'article', async () => {
  const env = makeEnv();
  const a = await createArticle(env);
  async function sendTag(tag) {
    const folder = `a/${a.id}/t-${tag}bbbbcccc`;
    for (const [v, e] of [['original', 'jpg'], ['web', 'webp'], ['thumb', 'webp']]) {
      const r = await call(env, 'PUT', `/api/admin/blobs/${folder}/${v}.${e}`, { body: Buffer.from(v + tag) });
      assert.equal(r.status, 201);
    }
    const r = await call(env, 'POST', `/api/admin/articles/${a.id}/tag`, { json: { folder, original_ext: 'jpg', web_ext: 'webp', thumb_ext: 'webp', original_name: 'tag.jpg' } });
    assert.equal(r.status, 200, await r.clone().text());
    return { folder, article: (await r.json()).article };
  }
  const t1 = await sendTag('aaaa');
  assert.equal(t1.article.tag_url, `${BASE}/img/${t1.folder}/web.webp`);
  assert.match(t1.article.tag_original, new RegExp(`^${BASE}/img/${t1.folder}/original\\.jpg\\?k=`));
  assert.equal((await call(env, 'GET', `/img/${t1.folder}/original.jpg`, { auth: false })).status, 404);
  const pub = (await (await call(env, 'GET', '/api/articles', { auth: false })).json()).articles[0];
  assert.equal(pub.tag_url, undefined, 'étiquette non publique');
  // mauvais emplacement
  assert.equal((await call(env, 'POST', `/api/admin/articles/${a.id}/tag`, { json: { folder: `a/${a.id}/1-aaaabbbbcccc`, original_ext: 'jpg' } })).status, 400);
  const t2 = await sendTag('dddd');
  assert.ok(![...env.PHOTOS.map.keys()].some((k) => k.startsWith(t1.folder)), 'ancienne étiquette effacée');
  await uploadPhoto(env, a.id, 1);
  assert.equal(env.PHOTOS.map.size, 6);
  assert.equal((await call(env, 'DELETE', `/api/admin/articles/${a.id}`)).status, 200);
  assert.equal(env.PHOTOS.map.size, 0);
  assert.ok(t2);
});

test('lecture de l\'étiquette par l\'IA (simulée)', async () => {
  const calls = [];
  const env = makeEnv({
    AI: {
      async run(model, input) {
        calls.push({ model, input });
        if (model.includes('llama-3.2') && !calls.some((c) => c.input.prompt === 'agree')) throw new Error('5016: Prior to using this model, you must submit the prompt "agree"');
        if (input.prompt === 'agree') return { response: 'ok' };
        return model.includes('gemma')
          ? { choices: [{ message: { content: '```json\n{"code": "HN-T048", "ad": "AD2004", "text": "品番 HN-T048"}\n```' } }] }
          : { response: '{"code":"HN-T048","ad":"2004","text":"品番\\nHN-T048\\nAD2004"}' };
      },
    },
  });
  const a = await createArticle(env);
  assert.equal((await call(env, 'POST', `/api/admin/articles/${a.id}/tag/read`)).status, 400, 'sans photo');
  const folder = `a/${a.id}/t-aaaabbbbcccc`;
  for (const [v, e] of [['original', 'jpg'], ['web', 'webp']]) await call(env, 'PUT', `/api/admin/blobs/${folder}/${v}.${e}`, { body: Buffer.from('IMG' + v) });
  await call(env, 'POST', `/api/admin/articles/${a.id}/tag`, { json: { folder, original_ext: 'jpg', web_ext: 'webp' } });

  let r = await call(env, 'POST', `/api/admin/articles/${a.id}/tag/read`);
  assert.equal(r.status, 200, await r.clone().text());
  let out = await r.json();
  assert.equal(out.code, 'HN-T048');
  assert.equal(out.ad, '2004');
  assert.match(out.text, /品番/);
  const sent = calls.at(-1).input.messages[0].content[1].image_url.url;
  assert.equal(sent, 'data:image/webp;base64,' + Buffer.from('IMGweb').toString('base64'));

  r = await call(env, 'POST', `/api/admin/articles/${a.id}/tag/read?model=${encodeURIComponent('@cf/google/gemma-3-12b-it')}`);
  out = await r.json();
  assert.equal(out.code, 'HN-T048');
  assert.equal(out.ad, '2004');

  r = await call(env, 'POST', `/api/admin/articles/${a.id}/tag/read?model=${encodeURIComponent('@cf/meta/llama-3.2-11b-vision-instruct')}`);
  assert.equal(r.status, 200);
  assert.ok(calls.some((c) => c.input.prompt === 'agree'), 'licence acceptée automatiquement');

  assert.equal((await call(env, 'POST', `/api/admin/articles/${a.id}/tag/read?model=autre`)).status, 400);
  assert.equal((await call(env, 'POST', `/api/admin/articles/${a.id}/tag/read`, { auth: false })).status, 401);
});

test('lecture de l\'étiquette par Google Vision, avec secours IA', async () => {
  const realFetch = globalThis.fetch;
  let googleCalls = 0, fail = false;
  globalThis.fetch = async (url, init) => {
    if (String(url).startsWith('https://vision.googleapis.com/')) {
      googleCalls++;
      const body = JSON.parse(init.body);
      assert.equal(body.requests[0].features[0].type, 'TEXT_DETECTION');
      assert.deepEqual(body.requests[0].imageContext.languageHints, ['ja', 'en']);
      assert.ok(String(url).includes('key=cle-google'));
      if (fail) return new Response(JSON.stringify({ error: { message: 'quota' } }), { status: 429 });
      return new Response(JSON.stringify({ responses: [{ fullTextAnnotation: { text: '品番\nHN-T048\nサイズ M\nAD2004\n' } }] }));
    }
    return realFetch(url, init);
  };
  try {
    const env = makeEnv({ GOOGLE_VISION_KEY: 'cle-google', AI: { run: async () => ({ response: '{"code":"HN-T048","ad":"2004","text":"ia"}' }) } });
    const a = await createArticle(env);
    const folder = `a/${a.id}/t-aaaabbbbcccc`;
    for (const [v, e] of [['original', 'jpg'], ['web', 'webp']]) await call(env, 'PUT', `/api/admin/blobs/${folder}/${v}.${e}`, { body: Buffer.from('IMG' + v) });
    await call(env, 'POST', `/api/admin/articles/${a.id}/tag`, { json: { folder, original_ext: 'jpg', web_ext: 'webp' } });
    let out = await (await call(env, 'POST', `/api/admin/articles/${a.id}/tag/read`)).json();
    assert.equal(out.engine, 'google');
    assert.match(out.text, /HN-T048/);
    assert.equal(googleCalls, 1);
    fail = true;
    out = await (await call(env, 'POST', `/api/admin/articles/${a.id}/tag/read`)).json();
    assert.equal(out.engine, 'ai');
    assert.match(out.fallback, /quota/);
    out = await (await call(env, 'POST', `/api/admin/articles/${a.id}/tag/read?engine=ai`)).json();
    assert.equal(out.engine, 'ai');
    assert.equal((await (await call(env, 'GET', '/api/health', { auth: false })).json()).ocr, 'google');
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('garde-fou : au-delà de la limite mensuelle, Google n\'est plus appelé', async () => {
  const realFetch = globalThis.fetch;
  let googleCalls = 0;
  globalThis.fetch = async (url, init) => {
    if (String(url).startsWith('https://vision.googleapis.com/')) {
      googleCalls++;
      return new Response(JSON.stringify({ responses: [{ fullTextAnnotation: { text: 'HN-T048 AD2004' } }] }));
    }
    return realFetch(url, init);
  };
  try {
    const env = makeEnv({ GOOGLE_VISION_KEY: 'k', GOOGLE_MONTHLY_LIMIT: '2', AI: { run: async () => ({ response: '{"code":"HN-T048","ad":"2004","text":"ia"}' }) } });
    const a = await createArticle(env);
    const folder = `a/${a.id}/t-aaaabbbbcccc`;
    for (const [v, e] of [['original', 'jpg'], ['web', 'webp']]) await call(env, 'PUT', `/api/admin/blobs/${folder}/${v}.${e}`, { body: Buffer.from('IMG' + v) });
    await call(env, 'POST', `/api/admin/articles/${a.id}/tag`, { json: { folder, original_ext: 'jpg', web_ext: 'webp' } });
    const read = async () => (await call(env, 'POST', `/api/admin/articles/${a.id}/tag/read`)).json();
    assert.equal((await read()).engine, 'google');
    assert.equal((await read()).engine, 'google');
    const third = await read();
    assert.equal(third.engine, 'ai');
    assert.match(third.fallback, /limite mensuelle/);
    assert.equal(googleCalls, 2);
    const u = await (await call(env, 'GET', '/api/admin/ocr-usage')).json();
    assert.equal(u.google, 2);
    assert.equal(u.ai, 1);
    assert.equal(u.google_limit, 2);
    // la limite ne peut jamais dépasser 1 000
    const env2 = makeEnv({ GOOGLE_VISION_KEY: 'k', GOOGLE_MONTHLY_LIMIT: '5000' });
    assert.equal((await (await call(env2, 'GET', '/api/admin/ocr-usage')).json()).google_limit, 1000);
    const env3 = makeEnv({ GOOGLE_VISION_KEY: 'k' });
    assert.equal((await (await call(env3, 'GET', '/api/admin/ocr-usage')).json()).google_limit, 900);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('application installable : manifeste et icônes de l\'admin', async () => {
  const env = makeEnv();
  let r = await call(env, 'GET', '/admin/manifest.webmanifest', { auth: false });
  assert.equal(r.status, 200);
  const m = await r.json();
  assert.equal(m.display, 'standalone');
  assert.equal(m.start_url, '/admin');
  assert.equal(m.short_name, 'CdA Admin');
  for (const s of [180, 192, 512]) {
    r = await call(env, 'GET', `/admin/icon-${s}.png`, { auth: false });
    assert.equal(r.status, 200);
    assert.equal(r.headers.get('Content-Type'), 'image/png');
    const buf = Buffer.from(await r.arrayBuffer());
    assert.equal(buf.subarray(1, 4).toString(), 'PNG');
    assert.equal(buf.readUInt32BE(16), s, 'largeur de l\'icône');
  }
  const html = await (await call(env, 'GET', '/admin', { auth: false })).text();
  assert.match(html, /rel="apple-touch-icon" href="\/admin\/icon-180.png"/);
  assert.match(html, /rel="manifest"/);
});

test('le catalogue (site autorisé) peut utiliser l\'admin, les autres sites non', async () => {
  const env = makeEnv({ ADMIN_ORIGINS: 'https://jia999999.github.io, http://localhost:8787' });
  const ok = 'https://jia999999.github.io';
  let r = await call(env, 'OPTIONS', '/api/admin/articles', { auth: false, headers: { Origin: ok, 'Access-Control-Request-Method': 'PUT', 'Access-Control-Request-Headers': 'authorization' } });
  assert.equal(r.status, 204);
  assert.equal(r.headers.get('Access-Control-Allow-Origin'), ok);
  assert.match(r.headers.get('Access-Control-Allow-Headers'), /Authorization/);
  r = await call(env, 'OPTIONS', '/api/admin/articles', { auth: false, headers: { Origin: 'https://pirate.example' } });
  assert.equal(r.status, 403);
  assert.equal(r.headers.get('Access-Control-Allow-Origin'), null);
  r = await call(env, 'GET', '/api/admin/check', { headers: { Origin: ok } });
  assert.equal(r.status, 200);
  assert.equal(r.headers.get('Access-Control-Allow-Origin'), ok);
  r = await call(env, 'GET', '/api/admin/check', { auth: 'faux', headers: { Origin: ok } });
  assert.equal(r.status, 401);
  assert.equal(r.headers.get('Access-Control-Allow-Origin'), ok, 'erreur lisible par le catalogue');
  r = await call(env, 'GET', '/api/admin/check', { headers: { Origin: 'https://pirate.example' } });
  assert.equal(r.headers.get('Access-Control-Allow-Origin'), null);
  // page admin : intégrable seulement par le catalogue
  r = await call(env, 'GET', '/admin', { auth: false });
  assert.match(r.headers.get('Content-Security-Policy'), /frame-ancestors 'self' https:\/\/jia999999\.github\.io http:\/\/localhost:8787/);
  assert.equal(r.headers.get('X-Frame-Options'), null);
});

test('le formulaire reçoit le thème commun du site', async () => {
  const env = makeEnv();
  const html = await (await call(env, 'GET', '/admin', { auth: false })).text();
  assert.ok(!html.includes('/*__THEME__*/'));
  assert.match(html, /--ink: #111111;/);
  assert.match(html, /--radius-card: 16px;/);
  assert.match(html, /var\(--ink\)/);
  assert.ok(!html.includes('/*__APP_JS__*/'));
  assert.match(html, /gesturestart/);
  assert.match(html, /user-scalable=no/);
});

test('détourage : version transparente à côté de l\'originale, refus, vérification, échange et suppression', async () => {
  const env = makeEnv();
  const a = await createArticle(env);
  const { folder } = await uploadPhoto(env, a.id, 1);
  await uploadPhoto(env, a.id, 2, { tag: 'cccc' });

  // Aperçu sans enregistrer
  let r = await call(env, 'POST', `/api/admin/articles/${a.id}/photos/1/cutout?dry=1`, { json: { action: 'make' } });
  assert.equal(r.status, 200);
  assert.equal(r.headers.get('Content-Type'), 'image/webp');
  assert.match(Buffer.from(await r.arrayBuffer()).toString(), /^CUT\(ORIGINAL-/); // source = photo d'origine
  assert.equal(env.IMAGES.calls[0].segment, 'foreground');
  assert.equal(env.PHOTOS.map.has(`${folder}/cut-web.webp`), false);

  // Détourage enregistré : le site public affiche la version détourée
  r = await call(env, 'POST', `/api/admin/articles/${a.id}/photos/1/cutout`, { json: { action: 'make' } });
  assert.equal(r.status, 200, await r.clone().text());
  let art = (await r.json()).article;
  assert.equal(art.cut_state_1, 'auto');
  assert.match(art.pic_1, /cut-web\.webp\?v=\d+$/);
  assert.match(art.thumb_1, /cut-thumb\.webp\?v=\d+$/);
  assert.match(art.plain_1, /\/web\.webp$/);
  assert.match(art.original_1, /original\.jpg\?k=/); // l'originale est intacte
  assert.match(Buffer.from(env.PHOTOS.map.get(`${folder}/cut-thumb.webp`).buf).toString(), /^SMALL\(CUT\(/);
  let pub = (await (await call(env, 'GET', `/api/articles/${a.id}`, { auth: false })).json()).article;
  assert.match(pub.pic_1, /cut-web/);
  assert.equal(pub.cut_state_1, undefined); // détails réservés à l'admin
  assert.match(pub.pic_2, /\/web\.webp$/);

  // L'image détourée est servie
  r = await call(env, 'GET', '/img/' + `${folder}/cut-web.webp`, { auth: false });
  assert.equal(r.status, 200);

  // Refus → photo d'origine ; puis vérifié → détourée
  art = (await (await call(env, 'POST', `/api/admin/articles/${a.id}/photos/1/cutout`, { json: { action: 'off' } })).json()).article;
  assert.match(art.pic_1, /\/web\.webp$/);
  assert.equal(art.cut_state_1, 'off');
  art = (await (await call(env, 'POST', `/api/admin/articles/${a.id}/photos/1/cutout`, { json: { action: 'ok' } })).json()).article;
  assert.match(art.pic_1, /cut-web/);
  assert.equal((await call(env, 'POST', `/api/admin/articles/${a.id}/photos/2/cutout`, { json: { action: 'ok' } })).status, 400);
  assert.equal((await call(env, 'POST', `/api/admin/articles/${a.id}/photos/1/cutout`, { json: { action: 'x' } })).status, 400);
  assert.equal((await call(env, 'POST', `/api/admin/articles/${a.id}/photos/1/cutout`, { json: { action: 'make' }, auth: false })).status, 401);

  // Recadrage autour du vêtement : garde l'état « vérifié », nouvelle version de l'image
  const before = art.pic_1;
  r = await call(env, 'POST', `/api/admin/articles/${a.id}/photos/1/cutout`, { json: { action: 'trim', box: { x0: 0.1, y0: 0.25, x1: 0.9, y1: 1 } } });
  assert.equal(r.status, 200, await r.clone().text());
  art = (await r.json()).article;
  assert.equal(art.cut_state_1, 'ok');
  assert.notEqual(art.pic_1, before);
  assert.deepEqual(env.IMAGES.calls.find((c) => c.trim).trim, { top: 500, left: 100, bottom: 0, right: 100 });
  assert.match(env.PHOTOS.map.get(`${folder}/cut-web.webp`).buf.toString(), /^TRIM\(CUT\(/);
  assert.equal((await call(env, 'POST', `/api/admin/articles/${a.id}/photos/1/cutout`, { json: { action: 'trim', box: { x0: 0.5, y0: 0, x1: 0.51, y1: 1 } } })).status, 400);
  assert.equal((await call(env, 'POST', `/api/admin/articles/${a.id}/photos/2/cutout`, { json: { action: 'trim', box: { x0: 0, y0: 0, x1: 1, y1: 1 } } })).status, 400);

  // Remettre « à vérifier »
  art = (await (await call(env, 'POST', `/api/admin/articles/${a.id}/photos/1/cutout`, { json: { action: 'auto' } })).json()).article;
  assert.equal(art.cut_state_1, 'auto');
  assert.equal((await call(env, 'POST', `/api/admin/articles/${a.id}/photos/2/cutout`, { json: { action: 'auto' } })).status, 400);
  art = (await (await call(env, 'POST', `/api/admin/articles/${a.id}/photos/1/cutout`, { json: { action: 'ok' } })).json()).article;

  // Échange de positions : le détourage suit la photo
  art = (await (await call(env, 'POST', `/api/admin/articles/${a.id}/photos/swap`, { json: { from: 1, to: 2 } })).json()).article;
  assert.match(art.pic_2, /cut-web/);
  assert.equal(art.cut_state_2, 'ok');
  assert.equal(art.cut_state_1, '');

  // Nouvelle photo à la même place : l'ancien détourage n'est plus affiché, et ses fichiers sont supprimés
  await uploadPhoto(env, a.id, 2, { tag: 'dddd' });
  art = (await (await call(env, 'GET', `/api/admin/articles/${a.id}`)).json()).article;
  assert.equal(art.cut_state_2, '');
  assert.match(art.pic_2, /\/web\.webp$/);
  assert.equal(env.PHOTOS.map.has(`${folder}/cut-web.webp`), false);

  // Suppression de l'article : plus aucun fichier
  r = await call(env, 'POST', `/api/admin/articles/${a.id}/photos/2/cutout`, { json: { action: 'make' } });
  await call(env, 'DELETE', `/api/admin/articles/${a.id}`);
  assert.equal([...env.PHOTOS.map.keys()].filter((k) => k.startsWith(`a/${a.id}/`)).length, 0);
});

test('détourage : erreur claire si Cloudflare Images n\'est pas branché', async () => {
  const env = makeEnv({ IMAGES: undefined });
  const a = await createArticle(env);
  await uploadPhoto(env, a.id, 1);
  const r = await call(env, 'POST', `/api/admin/articles/${a.id}/photos/1/cutout`, { json: { action: 'make' } });
  assert.equal(r.status, 500);
  assert.match((await r.json()).error, /IMAGES/);
});

test('SHOW_CUTOUTS = "0" : le site affiche les photos d\'origine, le détourage reste enregistré', async () => {
  const env = makeEnv({ SHOW_CUTOUTS: '0' });
  const a = await createArticle(env);
  await uploadPhoto(env, a.id, 1);
  const art = (await (await call(env, 'POST', `/api/admin/articles/${a.id}/photos/1/cutout`, { json: { action: 'make' } })).json()).article;
  assert.match(art.pic_1, /\/web\.webp$/);
  assert.equal(art.cut_state_1, 'auto');
  assert.match(art.cut_1, /cut-web/);
  const pub = (await (await call(env, 'GET', `/api/articles/${a.id}`, { auth: false })).json()).article;
  assert.match(pub.pic_1, /\/web\.webp$/);
});

test('détourage plus doux envoyé par le formulaire : enregistré et validé', async () => {
  const env = makeEnv();
  const a = await createArticle(env);
  const { folder } = await uploadPhoto(env, a.id, 1);
  let art = (await (await call(env, 'POST', `/api/admin/articles/${a.id}/photos/1/cutout`, { json: { action: 'make' } })).json()).article;
  assert.equal(art.cut_level_1, 'fort');
  // Fichiers pas encore envoyés → refus
  assert.equal((await call(env, 'POST', `/api/admin/articles/${a.id}/photos/1/cutout`, { json: { action: 'upload', ext: 'png', level: 'doux' } })).status, 400);
  for (const n of ['cut-web', 'cut-thumb']) {
    const r = await call(env, 'PUT', `/api/admin/blobs/${folder}/${n}.png`, { body: Buffer.from('PNG-' + n), headers: { 'Content-Type': 'image/png' } });
    assert.equal(r.status, 201);
  }
  assert.equal((await call(env, 'POST', `/api/admin/articles/${a.id}/photos/1/cutout`, { json: { action: 'upload', ext: 'gif', level: 'doux' } })).status, 400);
  assert.equal((await call(env, 'POST', `/api/admin/articles/${a.id}/photos/1/cutout`, { json: { action: 'upload', ext: 'png', level: 'x' } })).status, 400);
  const r = await call(env, 'POST', `/api/admin/articles/${a.id}/photos/1/cutout`, { json: { action: 'upload', ext: 'png', level: 'doux' } });
  assert.equal(r.status, 200, await r.clone().text());
  art = (await r.json()).article;
  assert.equal(art.cut_level_1, 'doux');
  assert.equal(art.cut_state_1, 'ok');
  assert.match(art.pic_1, /cut-web\.png\?v=/);
  assert.equal(env.PHOTOS.map.has(`${folder}/cut-web.webp`), false); // l'ancien détourage est supprimé
  // Retour au détourage fort
  art = (await (await call(env, 'POST', `/api/admin/articles/${a.id}/photos/1/cutout`, { json: { action: 'make' } })).json()).article;
  assert.equal(art.cut_level_1, 'fort');
  assert.match(art.pic_1, /cut-web\.webp/);
  assert.equal(env.PHOTOS.map.has(`${folder}/cut-web.png`), false);
});
