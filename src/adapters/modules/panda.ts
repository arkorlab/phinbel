import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

import { importFile } from './load.js';

// Panda's config file is trusted application code, usually transpiled to
// CommonJS then installed in Module._extensions. Use a private graph instead.
export async function bundleNRequire(file: string, { cwd = process.cwd() } = {}) {
  const dependencies: string[] = [];
  const mod = importFile(file, join(cwd, 'index.js'), {
    typescript: true,
    onImport: (url) => dependencies.push(relative(cwd, fileURLToPath(url))),
  });
  return { mod: mod.default ?? mod, dependencies };
}
