import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

// Reproduce the import-only export map nested below a different installed
// version. Falling back to the parent would lose the marker.
export async function legacyXz(root) {
  const dir = join(root, 'legacy/node_modules/node-liblzma');
  const main = './lib/lzma.js';
  const manifest = {
    name: 'node-liblzma',
    version: '2.0.0',
    type: 'module',
    main,
    exports: { '.': { import: main, types: './index.d.ts' } },
  };
  await mkdir(join(dir, 'lib'), { recursive: true });
  await writeFile(join(dir, 'package.json'), JSON.stringify(manifest));
  await writeFile(join(dir, main), "export const marker = 'legacy-xz'");
  const caller = join(root, 'legacy/use.cjs');
  await writeFile(caller, "module.exports = require('node-liblzma').marker");
  return caller;
}
