// Test de bout en bout du script de migration : faux serveur AppSheet + Worker local
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import worker from '../src/index.js';
import { makeEnv } from './mocks.mjs';
import { legacyIdOf, photoUrl } from '../migration/migrate-from-appsheet.mjs';

let sharp = null;
try { sharp = (await import('sharp')).default; } catch { /* optionnel */ }

test('photoUrl convertit les différents formats AppSheet / Drive', () => {
  assert.equal(photoUrl(''), null);
  assert.equal(photoUrl('https://exemple.fr/a.jpg'), 'https://exemple.fr/a.jpg');
  assert.equal(photoUrl('https://drive.google.com/file/d/1AbCdEfGhIjKlMnOpQrStUvWxYz123/view?usp=sharing'),
    'https://drive.google.com/uc?export=download&id=1AbCdEfGhIjKlMnOpQrStUvWxYz123');
  assert.equal(photoUrl('1AbCdEfGhIjKlMnOpQrStUvWxYz123'), 'https://drive.google.com/uc?export=download&id=1AbCdEfGhIjKlMnOpQrStUvWxYz123');
  assert.match(photoUrl('BD_Images/photo 1.jpg'), /gettablefileurl\?.*fileName=BD_Images%2Fphoto%201\.jpg/);
});

test('legacyIdOf choisit une clé stable', () => {
  assert.equal(legacyIdOf({ ID: 'abc' }, { id: 'abc' }), 'abc');
  assert.equal(legacyIdOf({ Code: 'C1', _RowNumber: 4 }, { code: 'C1', _rownumber: 4 }), 'C1');
  assert.equal(legacyIdOf({ _RowNumber: 4 }, { _rownumber: 4 }), 'row-4');
});

test('migration complète, puis relance sans doublon', { skip: !sharp && 'sharp absent' }, async () => {
  const env = makeEnv();
  const bigJpeg = await sharp({ create: { width: 3000, height: 4000, channels: 3, background: '#a33' } }).jpeg({ quality: 95 }).toBuffer();
  const rows = [
    { ID: 'r1', Code: 'CDG-1', Name: 'Veste', Gamme: 'Homme', front: 'Y', Pic_1: 'IMG:big.jpg', pic_2: 'IMG:big.jpg', pic_tag: 'IMG:big.jpg' },
    { ID: 'r2', code: 'CDG-2', name: 'Jupe', gamme: 'Femme', front: 'N', pic_1: 'IMG:manquante.jpg' },
    { ID: 'r3', code: 'CDG-3', name: 'Sans photo', front: 'N' },
  ];

  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = Buffer.concat(chunks);
    const url = new URL(req.url, 'http://localhost');
    if (url.pathname.startsWith('/appsheet/')) {
      assert.equal(req.headers.applicationaccesskey, 'cle-test');
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify(rows.map((r) => ({
        ...r,
        ...Object.fromEntries(Object.entries(r).filter(([, v]) => String(v).startsWith('IMG:'))
          .map(([k, v]) => [k, `http://localhost:${server.address().port}/files/${v.slice(4)}`])),
      }))));
    }
    if (url.pathname === '/files/big.jpg') { res.writeHead(200, { 'Content-Type': 'image/jpeg' }); return res.end(bigJpeg); }
    if (url.pathname.startsWith('/files/')) { res.writeHead(404); return res.end('introuvable'); }
    // Tout le reste → Worker
    const headers = new Headers();
    for (const [k, v] of Object.entries(req.headers)) headers.set(k, Array.isArray(v) ? v.join(',') : v);
    const r = await worker.fetch(new Request('http://localhost' + req.url, {
      method: req.method, headers, body: ['GET', 'HEAD'].includes(req.method) ? undefined : body,
    }), env, {});
    res.writeHead(r.status, Object.fromEntries(r.headers));
    res.end(Buffer.from(await r.arrayBuffer()));
  });
  await new Promise((r) => server.listen(0, r));
  const port = server.address().port;

  const run = (...extra) => new Promise((resolve) => {
    const p = spawn(process.execPath, [fileURLToPath(new URL('../migration/migrate-from-appsheet.mjs', import.meta.url)), ...extra], {
      env: { ...process.env, APPSHEET_KEY: 'cle-test', APPSHEET_API_BASE: `http://localhost:${port}/appsheet`, API_URL: `http://localhost:${port}`, ADMIN_PASSWORD: 'motdepasse-test' },
    });
    let out = '';
    p.stdout.on('data', (d) => { out += d; });
    p.stderr.on('data', (d) => { out += d; });
    p.on('close', (code) => resolve({ code, out }));
  });

  try {
    const first = await run();
    assert.equal(first.code, 1, first.out); // une photo manquante → code 1
    assert.match(first.out, /Articles créés : 3/);
    assert.match(first.out, /Photos importées : 2/);
    assert.match(first.out, /Photos en erreur \(1\)/);

    const arts = env.DB.raw.prepare('SELECT * FROM articles ORDER BY id').all();
    assert.deepEqual(arts.map((a) => [a.code, a.name, a.front, a.legacy_id]),
      [['CDG-1', 'Veste', 1, 'r1'], ['CDG-2', 'Jupe', 0, 'r2'], ['CDG-3', 'Sans photo', 0, 'r3']]);

    const photos = env.DB.raw.prepare('SELECT * FROM photos ORDER BY position').all();
    assert.equal(photos.length, 2);
    const orig = env.PHOTOS.map.get(photos[0].key_original);
    assert.equal(orig.buf.length, bigJpeg.length, 'original conservé à l\'identique');
    assert.ok(orig.buf.equals(bigJpeg));
    const web = await sharp(env.PHOTOS.map.get(photos[0].key_web).buf).metadata();
    const thumb = await sharp(env.PHOTOS.map.get(photos[0].key_thumb).buf).metadata();
    assert.equal(web.format, 'webp');
    assert.deepEqual([web.width, web.height], [1500, 2000]);
    assert.deepEqual([thumb.width, thumb.height], [525, 700]);

    const second = await run();
    assert.match(second.out, /Articles ignorés \(déjà présents\) : 3/);
    assert.equal(env.DB.raw.prepare('SELECT COUNT(*) n FROM articles').get().n, 3);

    // Photos d'étiquettes
    const tags = await run('--tags');
    assert.match(tags.out, /Importées : 1/, tags.out);
    const t = env.DB.raw.prepare("SELECT tag_original, tag_web FROM articles WHERE legacy_id = 'r1'").get();
    assert.ok(env.PHOTOS.map.get(t.tag_original).buf.equals(bigJpeg));
    assert.match(t.tag_web, /^a\/\d+\/t-[0-9a-f]+\/web\.webp$/);
    const again = await run('--tags');
    assert.match(again.out, /Importées : 0/);
  } finally {
    server.close();
  }
});
