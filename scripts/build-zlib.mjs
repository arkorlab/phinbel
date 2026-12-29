import { copyFile, readFile, writeFile } from 'node:fs/promises';
import zlib from 'node:zlib';

import { build } from 'esbuild';

// Snapshot Node's public numeric tables at pack time. No node: imports or
// runtime lookup in Workers. CommonJS also exposes non-enumerable constants.
const dir = 'dist/adapters/zlib/';
const { Z_MAX_CHUNK, ...constants } = zlib.constants;
const legacy = Object.keys(zlib.constants).filter((key) => Object.hasOwn(zlib, key));
await writeFile(
  dir + 'constants.js',
  [
    'export const constants = Object.freeze({ ...' +
      JSON.stringify(constants) +
      ', Z_MAX_CHUNK: ' +
      Z_MAX_CHUNK +
      ' });',
    'export const codes = Object.freeze(' + JSON.stringify(zlib.codes) + ');',
    'export const { ' + legacy.join(', ') + ' } = constants;',
    '',
  ].join('\n'),
);
// Resolve the browser build here. A consuming bundler can have both the
// workerd and node conditions active, which would select node:stream again.
const { metafile } = await build({
  stdin: {
    contents:
      "export { Transform } from 'readable-stream'; export { Buffer } from 'phinbel-buffer'",
    resolveDir: process.cwd(),
  },
  outfile: dir + 'stream.js',
  bundle: true,
  metafile: true,
  alias: { buffer: 'phinbel-buffer' },
  platform: 'browser',
  format: 'esm',
  target: 'es2023',
});
// Include the license of every dependency actually shipped in the bundle.
const packages = new Set();
for (const file of Object.keys(metafile.inputs)) {
  const dir = /^((?:.*\/)?node_modules\/(?:@[^/]+\/)?[^/]+)\//.exec(file)?.[1];
  if (dir) packages.add(dir);
}
const notices = [];
for (const dir of [...packages].sort()) {
  const { name, version } = JSON.parse(await readFile(dir + '/package.json', 'utf8'));
  notices.push(name + ' ' + version + '\n\n' + (await readFile(dir + '/LICENSE', 'utf8')));
}
await writeFile(dir + 'THIRD-PARTY.txt', notices.join('\n'));
for (const name of ['constants.d.ts', 'stream.d.ts']) {
  await copyFile('src/adapters/zlib/' + name, dir + name);
}
