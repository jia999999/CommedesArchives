// Simulations locales de Cloudflare D1 (via SQLite de Node) et R2 (en mémoire)
import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';

class MockStatement {
  constructor(db, sql, args = []) { this.db = db; this.sql = sql; this.args = args; }
  bind(...args) { return new MockStatement(this.db, this.sql, args); }
  _stmt() { return this.db.prepare(this.sql); }
  async first() { return this._stmt().get(...this.args) ?? null; }
  async all() { return { results: this._stmt().all(...this.args) }; }
  async run() { const r = this._stmt().run(...this.args); return { meta: { changes: r.changes } }; }
}

export function mockD1() {
  const db = new DatabaseSync(':memory:');
  return {
    raw: db,
    prepare: (sql) => new MockStatement(db, sql),
    async batch(stmts) {
      db.exec('BEGIN');
      try {
        const out = [];
        for (const s of stmts) out.push(await s.run());
        db.exec('COMMIT');
        return out;
      } catch (e) {
        db.exec('ROLLBACK');
        throw e;
      }
    },
  };
}

export function mockR2() {
  const map = new Map();
  const meta = (key, o) => ({
    key,
    size: o.buf.length,
    httpEtag: `"${o.etag}"`,
    httpMetadata: o.httpMetadata,
    writeHttpMetadata(h) {
      if (o.httpMetadata.contentType) h.set('Content-Type', o.httpMetadata.contentType);
      if (o.httpMetadata.cacheControl) h.set('Cache-Control', o.httpMetadata.cacheControl);
    },
  });
  return {
    map,
    async put(key, body, opts = {}) {
      const buf = Buffer.from(await new Response(body).arrayBuffer());
      map.set(key, { buf, etag: createHash('md5').update(buf).digest('hex'), httpMetadata: opts.httpMetadata || {} });
    },
    async head(key) { return map.has(key) ? meta(key, map.get(key)) : null; },
    async get(key, opts = {}) {
      const o = map.get(key);
      if (!o) return null;
      const m = meta(key, o);
      const inm = opts.onlyIf && typeof opts.onlyIf.get === 'function' ? opts.onlyIf.get('if-none-match') : null;
      if (inm && inm === m.httpEtag) return m; // précondition échouée : pas de body
      return { ...m, body: new Blob([o.buf]).stream(), arrayBuffer: async () => o.buf.buffer.slice(o.buf.byteOffset, o.buf.byteOffset + o.buf.length) };
    },
    async delete(keys) { for (const k of [].concat(keys)) map.delete(k); },
  };
}

// Cloudflare Images (binding) : renvoie « CUT(...) » autour des octets reçus et note les options
export function mockImages() {
  const calls = [];
  return {
    calls,
    async info(stream) { await new Response(stream).arrayBuffer(); return { format: 'image/webp', width: 1000, height: 2000 }; },
    input(stream) {
      const chain = { opts: {} };
      return {
        transform(o) { Object.assign(chain.opts, o); return this; },
        async output(o) {
          const bytes = Buffer.from(await new Response(stream).arrayBuffer());
          calls.push({ ...chain.opts, output: o });
          const tag = chain.opts.segment ? 'CUT' : chain.opts.trim ? 'TRIM' : 'SMALL';
          return { response: () => new Response(Buffer.concat([Buffer.from(tag + '('), bytes.subarray(0, 20), Buffer.from(')')]), { headers: { 'Content-Type': o.format } }) };
        },
      };
    },
  };
}

export function makeEnv(extra = {}) {
  return { DB: mockD1(), PHOTOS: mockR2(), IMAGES: mockImages(), ADMIN_PASSWORD: 'motdepasse-test', ALLOWED_ORIGIN: '*', PUBLIC_PHOTOS_URL: '', ...extra };
}
