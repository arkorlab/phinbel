import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';

import { build } from 'esbuild';

import { callbackSource } from '../dist/callback-source.js';
import { compileSource } from '../dist/compile-source.js';
import { viz } from '../dist/embedded-wasm.js';
import { optionalSource } from '../dist/optional-source.js';
import { analyzeSource, parseSource } from '../dist/source-analysis.js';
import { workerURLs } from '../dist/worker-urls.js';

test('compiler rewrites keep the original prologue, scope and UTF-16 offsets', () => {
  const prefix = '#!/usr/bin/env node\n"use strict";';
  const body = `
    const _phinbelCompiler = "🐬";
    function local(Function) { return new Function("untouched") }
    function shadow(globalThis) { return new globalThis.Function("same") }
    return new Function("target");`;
  const result = compileSource('dot', prefix + body, '"adapter"');
  assert.equal(
    result,
    prefix +
      '\nconst _phinbelCompiler2 = require("adapter");\n' +
      body.replace('Function("target")', '_phinbelCompiler2.compile("target")'),
  );
  for (const code of [
    'new Function("local"); var Function;',
    'function f(){ return Function("local"); function Function(){} }',
    'const object = {Function: true}; object.Function("method");',
    'new Function("bad"); const =',
  ])
    assert.equal(compileSource('dot', code, '"adapter"'), code);
  const esm = compileSource('pegjs', 'export default eval("1");', '"adapter"');
  assert.match(esm, /import \* as _phinbelCompiler from "adapter";/);
  assert.match(esm, /export default _phinbelCompiler\.expression\("1"\);/);
});

test('optional compiler calls preserve chaining and only reserve names in scope', () => {
  const code = `
    const obj = {_phinbelCompiler: 1};
    function local(Function, eval) { Function?.("local"); eval?.("local") }
    Function?.("global"); Function?.apply(null, args); eval?.("1");`;
  const result = compileSource('pegjs', code, '"adapter"');
  assert.match(result, /const _phinbelCompiler = require/);
  assert.ok(result.includes('Function?.("local"); eval?.("local")'));
  assert.ok(result.includes('_phinbelCompiler.compile?.("global")'));
  assert.ok(result.includes('_phinbelCompiler.compile?.apply(null, args)'));
  assert.ok(result.includes('_phinbelCompiler.expression?.("1")'));
  assert.equal(compileSource('dot', 'eval?.("other")', '"adapter"'), 'eval?.("other")');
  assert.match(
    compileSource('dot', '_phinbelCompiler(); Function("test")', '"adapter"'),
    /const _phinbelCompiler2 = require/,
  );
});

test('optional dependencies guard only unbound require and one-argument dynamic imports', () => {
  const unchanged = `
    function local(require) { return require('peer') }
    function hoisted() { require('peer'); var require }
    loader.require('peer'); require?.('peer'); require('other');
    import('peer', {with: {type: 'json'}}); import(name);`;
  const code = unchanged + "\n/* 🐬 */ require('peer'); import('peer');";
  const result = optionalSource(code, ['peer']);
  assert.ok(result.startsWith(unchanged));
  assert.match(result, /try\{return require\('peer'\)/);
  assert.match(result, /import\('peer'\)\.catch/);
  assert.equal(optionalSource(result, ['peer']), result);
});

test('callback wrappers must be runtime bindings used only by direct calls in async bodies', () => {
  for (const code of [
    `import type wrap from 'deasync'; async function f(){wrap(cb)()}`,
    `import wrap from 'deasync'; export const op=wrap(cb); async function f(){op()}`,
    `import wrap from 'deasync'; const op=wrap(cb); export {op}; async function f(){op()}`,
    `import wrap from 'deasync'; async function f(x=wrap(cb)()){}`,
    `import wrap from 'deasync'; async function f(){class C { x=wrap(cb)() }}`,
    `import wrap from 'deasync'; async function f(){const op=wrap(cb); op?.()}`,
    `let wrap=require('deasync'); wrap=local; async function f(){wrap(cb)()}`,
    `async function f(require){const wrap=require('deasync'); wrap(cb)()}`,
  ]) {
    const program = parseSource(code, 'entry.ts');
    assert.ok(program, code);
    assert.deepEqual(callbackSource(analyzeSource(program)).edits, [], code);
  }
});

test('CommonJS callback entries preserve their top-level return and local bindings', async (t) => {
  const dir = await mkdtemp(join(import.meta.dirname, 'worker-analysis-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  for (const ext of ['cjs', 'cts']) {
    const entry = join(dir, 'entry.' + ext);
    await writeFile(
      entry,
      `
      'use strict';
      if (!module.parent) return;
      const wrap` +
        (ext === 'cts' ? ': any' : '') +
        ` = require('deasync');
      module.exports = async () => { wrap.sleep(1); return wrap(cb)() };`,
    );
    const { outputFiles } = await build({
      entryPoints: [entry],
      platform: 'node',
      format: 'cjs',
      write: false,
      plugins: [workerURLs(entry, {})],
    });
    const code = outputFiles[0].text;
    assert.match(code, /if \(!module\.parent\) return/);
    assert.match(code, /require\(".*callback\.js"\)/);
    assert.match(code, /await _delay\(1\)/);
    assert.match(code, /_capture\(cb\)/);
  }
});

test('one TSX entry links tasks, Wasm and callbacks without capturing user names', async (t) => {
  const dir = await mkdtemp(join(import.meta.dirname, 'worker-analysis-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const entry = join(dir, 'entry.tsx');
  await writeFile(join(dir, 'job.ts'), 'export default (n: number) => n + 1');
  await writeFile(
    entry,
    `
    'use strict';
    import {Piscina as Pool} from 'piscina';
    import wrap from 'deasync';
    const _capture = '🐬', _assetURL = 1;
    const file = new URL('./job.ts', import.meta.url);
    const run = wrap(cb => cb(null, 1));
    export async function load(_completed: number) {
      'use strict';
      const pool = new Pool({filename: file.href});
      const wasm = new URL(import.meta.resolve('wa-sqlite/dist/wa-sqlite.wasm'));
      return <div>{_capture}{_assetURL}{_completed}{run()}{pool}{wasm}</div>
    }
    export function local(URL) {
      return new URL(import.meta.resolve('wa-sqlite/dist/wa-sqlite.wasm'));
    }
  `,
  );
  const findings = [];
  const result = await build({
    entryPoints: [entry],
    format: 'esm',
    platform: 'node',
    write: false,
    plugins: [workerURLs(entry, { onFinding: (f) => findings.push(f) })],
  });
  const code = result.outputFiles[0].text;
  assert.deepEqual(findings.map((f) => f.source).sort(), ['deasync', 'piscina', 'wa-sqlite']);
  assert.match(code, /capture as _capture2/);
  assert.match(code, /assetURL as _assetURL2/);
  assert.match(code, /let _completed2;/);
  assert.match(code, /phinbel:job\/job.ts/);
  assert.match(code, /function local\((\w+)\)\s*\{\s*return new \1\(import\.meta\.resolve/);
});

test('embedded Wasm decodes a single string literal without evaluating expressions', () => {
  const source = (arg) =>
    'function findWasmBinary(){return binaryDecode(' +
    arg +
    ')}function getBinarySync(file){}var instance=await WebAssembly.instantiate(binary,imports);';
  const literal = JSON.stringify('\0asm\x01\0\0\0');
  assert.match(viz(source(literal)), /base64,AGFzbQEAAAA=/);
  for (const arg of ['load()', literal + ' + ""', 'x, ' + literal, 'unfinished(']) {
    assert.equal(viz(source(arg)), source(arg));
  }
});
