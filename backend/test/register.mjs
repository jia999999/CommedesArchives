// Permet à Node d'importer les fichiers .html comme du texte (comme le fait wrangler)
import { register } from 'node:module';

register('data:text/javascript,' + encodeURIComponent(`
  import { readFile } from 'node:fs/promises';
  import { fileURLToPath } from 'node:url';
  export async function load(url, context, next) {
    if (url.endsWith('.html') || url.endsWith('.sql') || url.endsWith('.css') || url.endsWith('/app.js')) {
      const text = await readFile(fileURLToPath(url), 'utf8');
      return { format: 'module', shortCircuit: true, source: 'export default ' + JSON.stringify(text) + ';' };
    }
    if (url.endsWith('.png')) {
      const b64 = (await readFile(fileURLToPath(url))).toString('base64');
      return { format: 'module', shortCircuit: true, source: 'export default Uint8Array.from(atob(' + JSON.stringify(b64) + '), (c) => c.charCodeAt(0)).buffer;' };
    }
    if (url.endsWith('.json') && !context.importAttributes?.type) {
      const text = await readFile(fileURLToPath(url), 'utf8');
      return { format: 'module', shortCircuit: true, source: 'export default ' + text + ';' };
    }
    return next(url, context);
  }
`));
