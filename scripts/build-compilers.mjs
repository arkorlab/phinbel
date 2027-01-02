import { copyFile, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { transform } from 'esbuild';

import { rewriteSource } from '../dist/source-rules.js';

// Internal aliases have different physical paths with npm and pnpm. Prepare
// these two fallbacks here, so a user's alias never needs an automatic rule.
export async function buildCompilers(outdir) {
  const notices = [];
  async function pinned(specifier, name, version, licenses) {
    const file = fileURLToPath(import.meta.resolve(specifier));
    const root = dirname(dirname(file));
    const manifest = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
    if (manifest.name !== name || manifest.version !== version)
      throw new Error('Review ' + specifier);
    notices.push(name + ' ' + version);
    for (const license of licenses) notices.push(await readFile(join(root, license), 'utf8'));
    return file;
  }

  const compiler = await pinned('phinbel-typescript-6', 'typescript', '6.0.3', [
    'LICENSE.txt',
    'ThirdPartyNoticeText.txt',
  ]);
  const source = await readFile(compiler, 'utf8');
  const typescript = rewriteSource('typescript', '6.0.3', 'lib/typescript.js', compiler, source);
  if (!typescript.includes('phinbelLibs')) throw new Error('Missing TypeScript libraries');
  const result = await transform(typescript, {
    minifyWhitespace: true,
    target: 'es2023',
    legalComments: 'inline',
  });
  await writeFile(join(outdir, 'ts6.cjs'), result.code);

  const native = await pinned('phinbel-rollup-4/dist/native.js', '@rollup/wasm-node', '4.71.1', [
    'LICENSE.md',
  ]);
  const glue = join(dirname(native), 'wasm-node/bindings_wasm.js');
  const binary = 'bindings_wasm_bg.wasm';
  const bindings = rewriteSource(
    '@rollup/wasm-node',
    '4.71.1',
    'dist/wasm-node/bindings_wasm.js',
    glue,
    await readFile(glue, 'utf8'),
  );
  const load = 'import phinbelWasm from "./' + binary + '";';
  const request = "require('./wasm-node/bindings_wasm.js')";
  const parser = await readFile(native, 'utf8');
  if (!bindings.startsWith(load) || !parser.includes(request))
    throw new Error('Review Rollup 4 bindings');
  await copyFile(join(dirname(glue), binary), join(outdir, 'rollup4.wasm'));
  await writeFile(
    join(outdir, 'rollup4.js'),
    [
      'import phinbelWasm from "./rollup4.wasm";',
      'const bindings={}, native={};',
      '(function(exports){',
      bindings.slice(load.length),
      '})(bindings);',
      '(function(exports){',
      parser.replace(request, 'bindings'),
      '})(native);',
      'export const {parse,parseAsync,xxhashBase16,xxhashBase36,xxhashBase64Url,flushLlvmCoverage}=native;',
      '',
    ].join('\n'),
  );
  await writeFile(join(outdir, 'COMPILER-NOTICES.txt'), notices.join('\n'));
}
