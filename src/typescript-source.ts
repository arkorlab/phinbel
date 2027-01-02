import { gzipSync } from 'node:zlib';

import type { packageAssets } from './package-assets.js';

// Only expose the compiler's own known lib files through its System.
// Neither the global filesystem nor other versions of TypeScript see them.
// Do not copy lib.*.d.ts files next to the user's output.
export function declarations(
  code: string,
  assets: ReturnType<typeof packageAssets>,
  location: string,
) {
  const root = location.slice(0, location.lastIndexOf('/'));
  const sources = assets.files('lib', /^lib(?:\.[a-z0-9.]+)?\.d\.ts$/);
  if (!sources.includes('lib/lib.d.ts')) return code;
  const map = Object.fromEntries(
    sources.map((path) => [
      root + path.slice(3),
      gzipSync(assets.read(path, 5 * 1024 * 1024)).toString('base64'),
    ]),
  );
  const read = '    function readFile(fileName, _encoding) {';
  const exists = '    function fileExists(path) {';
  const dir = '    function directoryExists(path) {';
  if (!code.includes(read) || !code.includes(exists) || !code.includes(dir)) return code;
  return code
    .replace(
      'const _os = require("os");',
      () => 'const phinbelLibs=' + JSON.stringify(map) + ';\n    const _os = require("os");',
    )
    .replace(
      read,
      () =>
        read +
        '\n' +
        '      if(Object.hasOwn(phinbelLibs,fileName)) return require("node:zlib").gunzipSync(Buffer.from(phinbelLibs[fileName],"base64")).toString("utf8");',
    )
    .replace(exists, exists + '\n      if(Object.hasOwn(phinbelLibs,path))return true;')
    .replace(dir, dir + '\n      if(path===' + JSON.stringify(root) + ')return true;');
}
