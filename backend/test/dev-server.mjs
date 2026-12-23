// Serveur local de démonstration : Worker + D1/R2 simulés + pages du site.
// Lancer :  node --no-warnings --import ./test/register.mjs test/dev-server.mjs
//   http://localhost:8787/admin        administration (mot de passe : motdepasse-test)
//   http://localhost:8787/site/        page d'accueil branchée sur l'API locale
//   http://localhost:8787/site/catalogue-api.html
import http from 'node:http';
import { readFile, writeFile } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import worker from '../src/index.js';
import { makeEnv } from './mocks.mjs';
import { createRequire } from 'node:module';

// Test uniquement : faux Cloudflare Images avec sharp (le « détourage » efface la couleur du coin de l'image)
const sharp = createRequire(import.meta.url)(process.env.SHARP_PATH || '/opt/npm-tools/node_modules/sharp');
const SEG_TOL = Number(process.env.SEG_TOL || 30);
const fakeImages = {
  async info(stream) { const m = await sharp(Buffer.from(await new Response(stream).arrayBuffer())).metadata(); return { format: 'image/' + m.format, width: m.width, height: m.height }; },
  input(stream) {
    const opts = {};
    return {
      transform(o) { Object.assign(opts, o); return this; },
      async output(o) {
        let img = sharp(Buffer.from(await new Response(stream).arrayBuffer())).rotate();
        if (opts.segment) {
          const { data, info } = await img.ensureAlpha().raw().toBuffer({ resolveWithObject: true });
          const [r, g, b] = [data[0], data[1], data[2]];
          for (let i = 0; i < data.length; i += 4) if (Math.abs(data[i] - r) + Math.abs(data[i + 1] - g) + Math.abs(data[i + 2] - b) < SEG_TOL) data[i + 3] = 0;
          img = sharp(data, { raw: info });
        }
        if (opts.trim) {
          const m = await sharp(await img.png().toBuffer()).metadata();
          const t = opts.trim;
          img = sharp(await img.png().toBuffer()).extract({ left: t.left, top: t.top, width: m.width - t.left - t.right, height: m.height - t.top - t.bottom });
        }
        if (opts.width) img = sharp(await img.png().toBuffer()).resize(opts.width, opts.height, { fit: 'inside', withoutEnlargement: true });
        const buf = await img.webp({ quality: 90 }).toBuffer();
        return { response: () => new Response(buf, { headers: { 'Content-Type': 'image/webp' } }) };
      },
    };
  },
};

const PORT = Number(process.env.PORT || 8787);
const SITE_PORT = Number(process.env.SITE_PORT || 8788);
const env = makeEnv({
  ADMIN_ORIGINS: `http://localhost:${SITE_PORT}`,
  IMAGES: fakeImages,
  // Test uniquement : fausse IA qui lit l'image avec tesseract
  AI: {
    async run(model, input) {
      const url = input.messages[0].content[1].image_url.url;
      const f = join(tmpdir(), `ai-${Date.now()}.img`);
      await writeFile(f, Buffer.from(url.split(',')[1], 'base64'));
      const text = await new Promise((resolve) => execFile('tesseract', [f, '-'], (err, out) => resolve(err ? '' : out)));
      const code = (text.match(/[0-9A-Z][A-Z]-[A-Z]\d{3}/) || [''])[0];
      const ad = (text.match(/AD(\d{4})/) || ['', ''])[1];
      return { response: JSON.stringify({ code, ad, text }) };
    },
  },
});
const SITE_DIR = new URL('../../', import.meta.url);

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, `http://localhost:${PORT}`);
    // Test uniquement : OCR local avec le programme tesseract (même moteur que Tesseract.js)
    if (url.pathname === '/__ocr' && req.method === 'POST') {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const f = join(tmpdir(), `ocr-${Date.now()}.png`);
      await writeFile(f, Buffer.concat(chunks));
      const text = await new Promise((resolve) => execFile('tesseract', [f, '-'], (err, out) => resolve(err ? '' : out)));
      res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
      return res.end(text);
    }
    if (url.pathname.startsWith('/site/')) {
      const name = url.pathname.slice(6) || 'index.html';
      if (!/^[\w.-]+\.(html|png|webmanifest|css|js)$/.test(name)) { res.writeHead(404); return res.end(); }
      let data = await readFile(new URL(name, SITE_DIR));
      if (name.endsWith('.html')) {
        data = data.toString('utf8').replace(/const API_URL = '[^']*';/, `const API_URL = 'http://localhost:${PORT}';`);
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      } else res.writeHead(200, { 'Content-Type': { png: 'image/png', css: 'text/css', js: 'text/javascript', webmanifest: 'application/manifest+json' }[name.split('.').pop()] });
      return res.end(data);
    }
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const headers = new Headers();
    for (const [k, v] of Object.entries(req.headers)) headers.set(k, Array.isArray(v) ? v.join(',') : v);
    const r = await worker.fetch(new Request(url, {
      method: req.method, headers, body: ['GET', 'HEAD'].includes(req.method) ? undefined : Buffer.concat(chunks),
    }), env, {});
    const outHeaders = Object.fromEntries(r.headers);
    if (r.status >= 300 && r.status < 400 && outHeaders.location) outHeaders.location = outHeaders.location;
    res.writeHead(r.status, outHeaders);
    res.end(Buffer.from(await r.arrayBuffer()));
  } catch (err) {
    console.error(err);
    res.writeHead(500); res.end(String(err));
  }
});

server.listen(PORT, () => console.log(`Serveur local : http://localhost:${PORT}/admin  (mot de passe : ${env.ADMIN_PASSWORD})`));

// Site public sur une autre adresse (comme GitHub Pages en ligne) : http://localhost:8788/catalogue-api.html
http.createServer(async (req, res) => {
  const name = new URL(req.url, 'http://x').pathname.slice(1) || 'index.html';
  if (!/^[\w.-]+\.(html|png|webmanifest|css|js)$/.test(name)) { res.writeHead(404); return res.end(); }
  try {
    let data = await readFile(new URL(name, SITE_DIR));
    if (name.endsWith('.html')) data = data.toString('utf8').replace(/const API_URL = '[^']*';/, `const API_URL = 'http://localhost:${PORT}';`);
    res.writeHead(200, { 'Content-Type': name.endsWith('.html') ? 'text/html; charset=utf-8' : name.endsWith('.png') ? 'image/png' : name.endsWith('.css') ? 'text/css' : name.endsWith('.js') ? 'text/javascript' : 'application/manifest+json' });
    res.end(data);
  } catch { res.writeHead(404); res.end(); }
}).listen(SITE_PORT, () => console.log(`Site : http://localhost:${SITE_PORT}/catalogue-api.html`));
