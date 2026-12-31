import { readFile, readdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

// Vite's oxc-runtime hook reads the virtual helpers as source code. Neither
// the filesystem path nor a request-dependent module import exists at runtime.
export async function buildRuntime(outdir) {
  const root = dirname(fileURLToPath(import.meta.resolve('@oxc-project/runtime/package.json')));
  const dir = join(root, 'src/helpers/esm');
  const sources = {};
  for (const file of (await readdir(dir)).sort()) {
    if (/^[\w$]+\.js$/.test(file)) sources[file] = await readFile(join(dir, file), 'utf8');
  }
  if (!sources['extends.js']) throw new Error('Missing Oxc runtime helpers');
  await writeFile(
    join(outdir, 'oxc-helpers.cjs'),
    'module.exports = ' + JSON.stringify(sources) + ';\n',
  );
  const notices = ['@oxc-project/runtime 0.164.0'];
  for (const file of ['LICENSE', 'LICENSE-typescript', 'LICENSE-esbuild'])
    notices.push(await readFile(join(root, file), 'utf8'));
  await writeFile(join(outdir, 'OXC-NOTICES.txt'), notices.join('\n'));
}
