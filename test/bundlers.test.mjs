import assert from 'node:assert/strict';
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { runInNewContext } from 'node:vm';

import commonjs from '@rollup/plugin-commonjs';
import { nodeResolve } from '@rollup/plugin-node-resolve';
import { createRsbuild } from '@rsbuild/core';
import { rspack } from '@rspack/core';
import { build as esbuild, context as esbuildContext } from 'esbuild';
import phinbel from 'phinbel';
import esbuildPlugin from 'phinbel/esbuild';
import rolldownPlugin from 'phinbel/rolldown';
import rollupPlugin from 'phinbel/rollup';
import rsbuildPlugin from 'phinbel/rsbuild';
import rspackPlugin from 'phinbel/rspack';
import vitePlugin from 'phinbel/vite';
import webpackPlugin from 'phinbel/webpack';
import { rolldown } from 'rolldown';
import { rollup } from 'rollup';
import { build as vite } from 'vite';
import webpack from 'webpack';

import { legacyXz } from './legacy-xz.mjs';
import { request } from './workerd.mjs';

async function install(dir, name, manifest, files) {
  const pkg = join(dir, 'node_modules', name);
  await mkdir(pkg, { recursive: true });
  await writeFile(join(pkg, 'package.json'), JSON.stringify({ name, ...manifest }));
  if (name === 'fast-crc32c') {
    // A resolver that ignores the selected version, entry or subpath must
    // produce the wrong output even when the alternative file exists.
    await mkdir(join(pkg, 'impls'));
    await writeFile(join(pkg, 'impls/js_crc32c.js'), "export default 'incorrect fallback'");
  }
  for (const [file, contents] of Object.entries(files)) {
    await writeFile(join(pkg, file), contents);
  }
  return pkg;
}

// Put the temporary app below the repository so its dependencies can resolve
// the real fast-crc32c and bufferutil installed by the project's lockfile.
async function fixture(root) {
  const esm = (dir, name, source) =>
    install(
      dir,
      name,
      { version: '1.0.0', type: 'module', main: 'index.js' },
      { 'index.js': source },
    );
  const cjs = (dir, name, source) =>
    install(dir, name, { version: '1.0.0', main: 'index.cjs' }, { 'index.cjs': source });

  await install(
    root,
    'consumer',
    {
      main: 'index.cjs',
      dependencies: { 'fast-crc32c': '2.0.0', bufferutil: '4.3.0' },
    },
    {
      'index.cjs': `
      const crc = require('fast-crc32c')
      const { mask, unmask } = require('bufferutil')
      module.exports = input => {
        const bytes = Buffer.from(input)
        const out = Buffer.alloc(bytes.length)
        const key = Buffer.from([1, 2, 3, 4])
        mask(bytes, key, out, 0, bytes.length)
        const masked = out.toString('hex')
        unmask(out, key)
        return [crc.calculate(input).toString(16), masked, out.toString()]
      }
    `,
    },
  );

  // A global alias for fast-crc32c would also replace this newer copy.
  const sibling = await esm(root, 'sibling', "export { default } from 'fast-crc32c'");
  await install(
    sibling,
    'fast-crc32c',
    { version: '3.0.0', type: 'module', main: 'loader.js' },
    {
      'loader.js': "export default 'new version'",
    },
  );

  const deep = await esm(root, 'deep', "export { default } from 'fast-crc32c/custom.js'");
  await install(
    deep,
    'fast-crc32c',
    { version: '2.0.0', type: 'module', main: 'loader.js' },
    {
      'loader.js': "throw new Error('unexpected root import')",
      'custom.js': "export default 'subpath'",
    },
  );

  const conditional = await esm(root, 'conditional', "export { default } from 'fast-crc32c'");
  await install(
    conditional,
    'fast-crc32c',
    {
      version: '2.0.0',
      type: 'module',
      exports: { workerd: './worker.js', default: './loader.js' },
    },
    {
      'loader.js': "throw new Error('unexpected default entry')",
      'worker.js': "export default 'workerd entry'",
    },
  );

  // The replacement's module format must determine the parser in both directions.
  const parent = await esm(
    root,
    'parent',
    `
    export { default } from 'original'
    export { default as reversed } from 'esm-source'
  `,
  );
  await cjs(parent, 'original', "module.exports = 'original'");
  await esm(parent, 'esm-source', "export default 'unreplaced'");
  await cjs(root, 'cjs-target', "module.exports = 'CommonJS replacement'");
  await esm(parent, 'replacement', "export default 'shadowed'");
  await install(
    root,
    'replacement',
    {
      type: 'module',
      exports: { workerd: './worker.js', default: './node.js' },
    },
    {
      'worker.js': "export default 'replacement'",
      'node.js': "throw new Error('Node-only replacement')",
    },
  );
  const entry = join(root, 'worker.mjs');
  await writeFile(
    entry,
    `
    import compute from 'consumer'
    import sibling from 'sibling'
    import deep from 'deep'
    import conditional from 'conditional'
    import override, { reversed } from 'parent'
    globalThis.result = [...compute('123456789'), sibling, deep, conditional, override, reversed]
  `,
  );
  return entry;
}

async function generate(bundle) {
  try {
    const { output } = await bundle.generate({ format: 'iife' });
    return output[0].code;
  } finally {
    await bundle.close();
  }
}

function compilerBuild(compile, createPlugin) {
  return async (entry, options, resolve = {}) => {
    const path = join(dirname(entry), 'dist');
    const stats = await promisify(compile)({
      context: dirname(entry),
      mode: 'development',
      devtool: false,
      target: 'webworker',
      entry,
      output: { path, filename: 'worker.js' },
      resolve: { conditionNames: ['workerd', '...'], ...resolve },
      plugins: [createPlugin(options)],
    });
    assert.ok(!stats.hasErrors(), stats.toString({ all: false, errors: true }));
    return readFile(join(path, 'worker.js'), 'utf8');
  };
}

const builds = {
  async esbuild(entry, options) {
    const result = await esbuild({
      absWorkingDir: dirname(entry),
      entryPoints: [entry],
      bundle: true,
      write: false,
      conditions: ['workerd'],
      plugins: [esbuildPlugin(options)],
    });
    return result.outputFiles[0].text;
  },
  async vite(entry, options) {
    const result = await vite({
      root: dirname(entry),
      configFile: false,
      logLevel: 'error',
      ssr: { target: 'webworker', noExternal: true, resolve: { conditions: ['workerd'] } },
      build: {
        ssr: entry,
        write: false,
        minify: false,
        rolldownOptions: { output: { format: 'iife' } },
      },
      plugins: [options ? vitePlugin({ ...options, environments: ['ssr'] }) : vitePlugin()],
    });
    return result.output[0].code;
  },
  async rollup(entry, options) {
    return generate(
      await rollup({
        input: entry,
        plugins: [
          rollupPlugin(options),
          nodeResolve({ exportConditions: ['workerd'] }),
          commonjs(),
        ],
      }),
    );
  },
  async rolldown(entry, options) {
    return generate(
      await rolldown({
        input: entry,
        resolve: { conditionNames: ['workerd'] },
        plugins: [rolldownPlugin(options)],
      }),
    );
  },
  webpack: compilerBuild(webpack, webpackPlugin),
  rspack: compilerBuild(rspack, rspackPlugin),
  async rsbuild(entry, options) {
    const root = dirname(entry);
    const instance = await createRsbuild({
      cwd: root,
      rsbuildConfig: {
        logLevel: 'error',
        source: { entry: { worker: entry } },
        resolve: { conditionNames: ['workerd', '...'] },
        output: {
          target: 'web-worker',
          filenameHash: false,
          distPath: { root: 'rsbuild', js: '' },
        },
        performance: { chunkSplit: { strategy: 'all-in-one' } },
        plugins: [rsbuildPlugin(options)],
      },
    });
    const result = await instance.build();
    await result.close();
    return readFile(join(root, 'rsbuild/worker.js'), 'utf8');
  },
};

test('Worker builds can load ZIP and iterable compression with both spellings and no global Buffer', async (t) => {
  const root = await mkdtemp(join(import.meta.dirname, 'bundlers-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const entry = join(root, 'worker.mjs');
  await writeFile(
    entry,
    `
    import zlib, { gzipSync, ZipEntry, ZipBuffer } from 'node:zlib'
    import { gunzipSync, createZipArchiveSync } from 'zlib'
    import { pullSync, textSync } from 'stream/iter'
    import { fromSync, bytesSync } from 'node:stream/iter'
    import { compressGzipSync } from 'zlib/iter'
    import { decompressGzipSync } from 'node:zlib/iter'
    const message = bytesSync(fromSync('worker'.repeat(100)))
    const entry = ZipEntry.createSync('message', message)
    const zip = new ZipBuffer(bytesSync(pullSync(createZipArchiveSync([entry]))))
    const content = zip.get('message').contentSync()
    const decoded = textSync(pullSync(content, compressGzipSync(), decompressGzipSync()))
    globalThis.result = [gunzipSync(gzipSync('worker')).toString(), zlib.crc32('123456789'), typeof Buffer, decoded]
  `,
  );
  for (const [name, build] of Object.entries(builds)) {
    await t.test(name, async () => {
      const findings = [];
      const code = await build(entry, {
        onFinding: (f) => findings.push(f.source),
      });
      assert.ok(
        [
          'node:zlib',
          'zlib',
          'node:zlib/iter',
          'zlib/iter',
          'node:stream/iter',
          'stream/iter',
        ].every((id) => findings.includes(id)),
        JSON.stringify(findings),
      );
      const context = {
        TextEncoder,
        TextDecoder,
        queueMicrotask,
        setTimeout,
        clearTimeout,
        atob,
        navigator,
        AbortController,
        AbortSignal,
      };
      runInNewContext(code, context);
      assert.deepEqual(
        [...context.result],
        ['worker', 0xcbf43926, 'undefined', 'worker'.repeat(100)],
      );
    });
  }
});

test('native Worker bundles retain host modules and supply missing Node APIs', async (t) => {
  const root = await mkdtemp(join(import.meta.dirname, 'bundlers-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const input = join(root, 'input.mjs');
  await writeFile(
    join(root, 'consumer.cjs'),
    "module.exports = [require('module'),require('node:readline/promises'),require('fs'),require('fs/promises')]",
  );
  await writeFile(
    input,
    `
    import { ZipEntry, ZipBuffer, createZipArchiveSync, gzipSync } from 'node:zlib'
    import {bytesSync,pullSync,textSync} from 'node:stream/iter'
    import {compressGzipSync,decompressGzipSync} from 'node:zlib/iter'
    import {Buffer, isLatin1} from 'node:buffer'
    import {parseArgs, format} from 'node:util'
    import Module, {SourceMap} from 'node:module'
    import {promises} from 'readline'
    import {createInterface} from 'node:readline/promises'
    import fs from 'node:fs'
    import {mkstemp} from 'node:fs/promises'
    import {ReadableStreamTee} from 'node:stream/web'
    import legacy from './consumer.cjs'
    globalThis.run = async () => {
      const zip = new ZipBuffer(bytesSync(createZipArchiveSync([ZipEntry.createSync('x',bytesSync('worker'))])))
      const data = zip.get('x').contentSync()
      const lines = []
      for await (const line of createInterface({input:['one\\ntwo']})) lines.push(line)
      const {path,handle}=await mkstemp('/tmp/bundler-')
      await handle.writeFile('three')
      for await (const line of handle.readLines({start:0})) lines.push(line)
      const blob = fs.openAsBlobSync(path)
      fs.unlinkSync(path)
      const [left,right]=ReadableStreamTee(blob.textStream(),true)
      const copy=await right.getReader().read()
      await left.cancel()
      const source = new SourceMap({version:3,sources:['original.ts'],names:[],mappings:'AAAA'})
      return [textSync(pullSync(data,compressGzipSync(),decompressGzipSync())),
        gzipSync===globalThis.process.getBuiltinModule('node:zlib').gzipSync,
        Buffer.stringLength(data), isLatin1('café'), source.findEntry(0, 0).originalSource,
        format===globalThis.process.getBuiltinModule('node:util').format,
        parseArgs({args:['--ok'],options:{ok:{type:'boolean'}}}).values.ok, lines,
        legacy[0]===Module,legacy[1]===promises,legacy[2]===fs,legacy[3]===fs.promises,copy.value]
    }
  `,
  );
  for (const name of ['webpack', 'rspack', 'rsbuild', 'rollup', 'rolldown']) {
    await t.test(name, async () => {
      const options = { nodeCompat: true };
      let code;
      if (name === 'rollup' || name === 'rolldown') {
        const bundle =
          name === 'rollup'
            ? await rollup({ input, plugins: [rollupPlugin(options), nodeResolve(), commonjs()] })
            : await rolldown({ input, plugins: [rolldownPlugin(options)] });
        try {
          code = (await bundle.generate({ format: 'esm' })).output[0].code;
        } finally {
          await bundle.close();
        }
      } else code = await builds[name](input, options);
      assert.doesNotMatch(code, /zstdify|brotli-lib|pako|readable-stream/);
      const worker =
        code + '\nexport default {async fetch(){return Response.json(await globalThis.run())}}';
      assert.deepEqual(await request(worker), {
        status: 200,
        body: JSON.stringify([
          'worker',
          true,
          6,
          true,
          'original.ts',
          true,
          true,
          ['one', 'two', 'three'],
          true,
          true,
          true,
          true,
          'three',
        ]),
      });
    });
  }
});

test('Rollup, Rolldown and Vite preserve zlib externals chosen by the project and other plugins', async (t) => {
  const root = await mkdtemp(join(import.meta.dirname, 'bundlers-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const input = join(root, 'worker.mjs');
  await writeFile(input, "export {gzipSync} from 'node:zlib'");
  for (const decision of [false, { id: 'node:zlib', external: true }, undefined]) {
    const findings = [];
    const options = { nodeCompat: false, onFinding: (f) => findings.push(f) };
    const external = decision === undefined ? ['node:zlib'] : [];
    const project = {
      name: 'project',
      enforce: 'pre',
      resolveId(id) {
        if (id === 'node:zlib') return decision;
      },
    };
    for (const build of [rollup, rolldown]) {
      const plugins =
        build === rollup
          ? [rollupPlugin(options), project, nodeResolve(), commonjs()]
          : [rolldownPlugin(options), project];
      const bundle = await build({ input, external, plugins });
      try {
        const { output } = await bundle.generate({ format: 'esm' });
        assert.deepEqual(output[0].imports, ['node:zlib']);
      } finally {
        await bundle.close();
      }
    }
    const { output } = await vite({
      root,
      configFile: false,
      logLevel: 'error',
      plugins: [vitePlugin(options), project],
      ssr: { target: 'webworker', noExternal: true, resolve: { conditions: ['workerd'] } },
      build: { ssr: input, write: false, rolldownOptions: { external } },
    });
    assert.deepEqual(output[0].imports, ['node:zlib']);
    assert.deepEqual(findings, []);
  }
});

test('bundler subpaths expose the same no-argument default and named factory', async () => {
  for (const name of Object.keys(builds)) {
    const entry = await import(`phinbel/${name}`);
    assert.equal(entry.default, entry.phinbel);
    const plugin = entry.default();
    const original = phinbel[name]();
    if (name === 'webpack' || name === 'rspack') {
      assert.equal(typeof plugin.apply, 'function');
      assert.equal(typeof original.apply, 'function');
    } else {
      assert.equal(plugin.name, 'phinbel');
      assert.equal(plugin.name, original.name);
    }
    if (name === 'rsbuild') assert.equal(typeof plugin.setup, 'function');
  }
});

test('no-argument factories load overrides and a replacement registry from phinbel.config.ts', async (t) => {
  const root = await mkdtemp(join(import.meta.dirname, 'bundlers-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const entry = join(root, 'worker.mjs');
  await writeFile(
    entry,
    `
    import value from 'legacy'
    import root from 'fast-crc32c'
    import a from 'consumer-a'
    import b from 'consumer-b'
    globalThis.result = [value, root, a, b]
  `,
  );
  await install(
    root,
    'legacy',
    { main: 'index.mjs' },
    { 'index.mjs': "export default 'original'" },
  );
  await writeFile(join(root, 'worker-impl.mjs'), "export default 'worker'");
  // The custom registry replaces the built-in v2 rule. Each nested v3
  // copy must load its own ESM fallback, including its relative imports.
  await install(
    root,
    'fast-crc32c',
    { version: '2.0.0', type: 'module', main: 'loader.js' },
    { 'loader.js': "export default 'original v2'" },
  );
  for (const name of ['consumer-a', 'consumer-b']) {
    const consumer = await install(
      root,
      name,
      { main: 'index.mjs' },
      { 'index.mjs': "export { default } from 'fast-crc32c'" },
    );
    await install(
      consumer,
      'fast-crc32c',
      { version: '3.0.0', main: 'loader.cjs' },
      {
        'loader.cjs': "module.exports = 'original v3'",
        'impls/worker.mjs': "export { default } from './checksum.mjs'",
        'impls/checksum.mjs': `export default '${name} v3'`,
      },
    );
  }
  await writeFile(
    join(root, 'phinbel.config.ts'),
    `
    import { defineRegistry } from 'phinbel/registry'
    const target: string = './worker-impl.mjs'
    const registry = defineRegistry({
      rules: [{
        name: 'fast-crc32c', version: '3.0.0', entry: 'loader.cjs',
        replacement: 'impls/worker.mjs', reason: 'Use the portable checksum',
      }],
    })
    export default { overrides: { legacy: target }, registry }
  `,
  );
  for (const [name, build] of Object.entries(builds)) {
    await t.test(name, async () => {
      const cwd = process.cwd();
      try {
        if (name === 'rollup' || name === 'rolldown') process.chdir(root);
        const context = {};
        runInNewContext(await build(entry), context);
        assert.deepEqual(Array.from(context.result), [
          'worker',
          'original v2',
          'consumer-a v3',
          'consumer-b v3',
        ]);
      } finally {
        process.chdir(cwd);
      }
    });
  }
});

test('no-argument factories bundle package replacements and adapters through dependencies', async (t) => {
  const root = await mkdtemp(join(import.meta.dirname, 'bundlers-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const consumer = await install(
    root,
    'consumer',
    { main: 'index.cjs' },
    {
      'index.cjs': `
      const {crc32} = require('crc-native')
      const {crc32c} = require('@node-rs/crc32')
      const {fromUtf8} = require('@aws-sdk/util-utf8-node')
      const randomBytes = require('randombytes')
      const crcBuffer = require('buffer-crc32')
      const base64url = require('base64url')
      const bcrypt = require('bcryptjs')
      const {Buffer: Safer} = require('safer-buffer')
      const {customAlphabet} = require('nanoid')
      const uuid = require('uuid')
      module.exports = bytes => [
        crc32(bytes), crc32c(bytes.subarray(3), crc32c(bytes.subarray(0, 3))),
        fromUtf8('☕')[0], customAlphabet('x', 4)(2), uuid()[14], uuid.v1()[14],
        randomBytes(16).length, base64url(crcBuffer('123456789')), bcrypt.genSaltSync().length,
        Safer.alloc(2).toString('hex'), typeof Safer.allocUnsafe
      ]
    `,
    },
  );
  await install(
    consumer,
    'nanoid',
    { version: '3.1.19', browser: { './index.js': './index.browser.js' } },
    {
      'index.js': "throw new Error('old Node entry')",
      'index.browser.js': "throw new Error('old browser entry')",
    },
  );
  await install(
    consumer,
    'uuid',
    { version: '3.4.0' },
    { 'index.js': "throw new Error('Node crypto')" },
  );
  const entry = join(root, 'worker.mjs');
  await writeFile(
    entry,
    `
    import compute from 'consumer'
    import {crc32} from '@node-rs/crc32'
    import {toBase64} from '@smithy/util-base64'
    import {toUtf8} from '@smithy/util-utf8'
    import {fromString} from '@smithy/util-buffer-from'
    import {decodeStrict} from 'base64-url'
    import {ulid, decodeTime} from 'ulid'
    import {genSaltSync} from 'bcryptjs'
    import {Buffer as Safe} from 'safe-buffer'
    globalThis.result = [
      ...compute(new TextEncoder().encode('123456789')), crc32('☕'), toBase64('☕'),
      toUtf8(Uint8Array.of(226, 152, 149)), fromString('☕').toString('hex'),
      decodeStrict('4piV'), decodeTime(ulid(123)), genSaltSync().length,
      Safe.from('☕').toString('base64')
    ]
  `,
  );
  for (const [name, build] of Object.entries(builds)) {
    await t.test(name, async () => {
      const context = { TextEncoder, TextDecoder, Uint8Array, crypto, setTimeout };
      const code = await build(entry);
      runInNewContext(code, context);
      assert.deepEqual(Array.from(context.result), [
        0xcbf43926,
        0xe3069283,
        226,
        'xxxx',
        '4',
        '1',
        16,
        'y_Q5Jg',
        29,
        '0000',
        'undefined',
        1826273797,
        '4piV',
        '☕',
        'e29895',
        '☕',
        123,
        29,
        '4piV',
      ]);
    });
  }
});

test('bundlers rewrite minified QStash imports and inline XZ modules before parsing dependencies', async (t) => {
  const root = await mkdtemp(join(import.meta.dirname, 'bundlers-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const consumer = await install(
    root,
    'consumer',
    { type: 'module', main: 'index.js' },
    {
      'index.js': `
      export { local } from '@upstash/qstash'
      export { xzAsync, unxzAsync, ensureInlineInit } from 'node-liblzma/inline'
    `,
    },
  );
  await install(
    consumer,
    '@upstash/qstash',
    { version: '2.13.0', type: 'module', main: 'index.js' },
    {
      'index.js': 'var $=m=>"node:"+m;export const local=()=>import($("fs"))',
    },
  );
  const entry = join(root, 'worker.mjs');
  await writeFile(
    entry,
    `
    import {local,xzAsync,unxzAsync,ensureInlineInit} from 'consumer'
    globalThis.local=local
    globalThis.roundTrip=async () => {
      await ensureInlineInit()
      return new TextDecoder().decode(await unxzAsync(await xzAsync('Worker')))
    }
  `,
  );
  for (const [name, build] of Object.entries(builds)) {
    await t.test(name, async () => {
      const found = new Set();
      const code = await build(entry, { onFinding: ({ source }) => found.add(source) });
      assert.deepEqual([...found].sort(), ['@upstash/qstash', 'node-liblzma']);
      const context = { Uint8Array, TextEncoder, TextDecoder };
      runInNewContext(code, context);
      await assert.rejects(context.local(), /QStash/);
      assert.equal(await context.roundTrip(), 'Worker');
    });
  }
});

test('bundlers recover the import-only XZ root from a nested require', async (t) => {
  const root = await mkdtemp(join(import.meta.dirname, 'bundlers-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await legacyXz(root);
  const entry = join(root, 'main.mjs');
  await writeFile(entry, "import value from './legacy/use.cjs'; globalThis.result = value");
  for (const [name, build] of Object.entries(builds)) {
    await t.test(name, async () => {
      const code = await build(entry, { mode: 'strict' });
      const context = {};
      runInNewContext(code, context);
      assert.equal(context.result, 'legacy-xz');
    });
  }
});

test('bundlers replace transitive CommonJS dependencies and preserve other imports', async (t) => {
  const root = await mkdtemp(join(import.meta.dirname, 'bundlers-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const entry = await fixture(root);
  const options = { root, overrides: { original: 'replacement', 'esm-source': 'cjs-target' } };

  for (const [name, build] of Object.entries(builds)) {
    await t.test(name, async () => {
      const replacements = new Set();
      const code = await build(entry, {
        ...options,
        onFinding({ action, source }) {
          if (action === 'replace') replacements.add(source);
        },
      });
      assert.deepEqual(
        replacements,
        new Set(['fast-crc32c', 'bufferutil', 'original', 'esm-source']),
      );
      // No Node module resolver is available to rescue an externalized package.
      const context = { Buffer };
      runInNewContext(code, context);
      assert.deepEqual(Array.from(context.result), [
        'e3069283',
        '303030303434343c38',
        '123456789',
        'new version',
        'subpath',
        'workerd entry',
        'replacement',
        'CommonJS replacement',
      ]);
    });
  }

  await t.test('Vite leaves client bundles alone by default', async () => {
    const client = join(root, 'client.mjs');
    await writeFile(client, "import original from 'parent'; globalThis.result = original");
    const result = await vite({
      root,
      configFile: false,
      logLevel: 'error',
      build: { write: false, minify: false, rolldownOptions: { input: client } },
      plugins: [phinbel.vite(options)],
    });
    const context = {};
    runInNewContext(result.output[0].code, context);
    assert.equal(context.result, 'original');
  });
});

test('bundlers resolve automatic and explicit fallbacks under a directory containing #', async (t) => {
  const root = await mkdtemp(join(import.meta.dirname, 'bundlers-ticket#42-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const pkg = join(root, 'node_modules', 'fast-crc32c');
  await cp(dirname(fileURLToPath(import.meta.resolve('fast-crc32c'))), pkg, { recursive: true });
  const entry = join(root, 'worker.mjs');
  const adapter = join(root, 'adapter.cjs');
  await writeFile(adapter, "module.exports = 'explicit replacement'");
  await writeFile(
    entry,
    `
    import crc from 'fast-crc32c'
    import replacement from 'legacy'
    globalThis.result = [crc.calculate('123456789'), replacement]
  `,
  );
  for (const name of ['esbuild', 'webpack', 'rspack']) {
    await t.test(name, async () => {
      const replacements = [];
      const code = await builds[name](entry, {
        root,
        overrides: { legacy: './adapter.cjs' },
        onFinding: (f) => replacements.push(f.replacement),
      });
      assert.deepEqual(replacements.sort(), [adapter, join(pkg, 'impls/js_crc32c.js')]);
      const context = { Buffer };
      runInNewContext(code, context);
      assert.deepEqual(Array.from(context.result), [0xe3069283, 'explicit replacement']);
    });
  }
});

test('webpack and Rspack preserve both module formats of the same installed version', async (t) => {
  const root = await mkdtemp(join(import.meta.dirname, 'bundlers-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, 'package.json'), '{}');
  const entry = join(root, 'worker.js');
  await writeFile(
    entry,
    `
    import bigint, { toBigIntLE } from '@vekexasia/bigint-buffer2'
    const { toBufferBE } = require('@vekexasia/bigint-buffer2')
    globalThis.result = [bigint.getImplementation(), toBigIntLE(toBufferBE(0x1234n, 2))]
  `,
  );
  for (const name of ['webpack', 'rspack']) {
    await t.test(name, async () => {
      const files = new Set();
      const code = await builds[name](
        entry,
        { nodeCompat: false, onFinding: (row) => files.add(basename(row.replacement)) },
        { conditionNames: ['node', '...'] },
      );
      assert.deepEqual(files, new Set(['bigint2.cjs', 'bigint2.js']));
      const context = {};
      runInNewContext(code, context);
      assert.deepEqual(Array.from(context.result), ['js', 0x3412n]);
    });
  }
});

test('explicit overrides respect package export conditions', async (t) => {
  const root = await mkdtemp(join(import.meta.dirname, 'bundlers-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  // Keep worker.js in auto mode so Rspack recognizes both import and require().
  await writeFile(join(root, 'package.json'), '{}');
  async function run(build, source, overrides) {
    const entry = join(root, 'worker.js');
    await writeFile(entry, source);
    const context = {};
    runInNewContext(await build(entry, { root, overrides }), context);
    return context.result;
  }

  await writeFile(join(root, 'adapter.mjs'), "export default 'adapter'");
  await t.test('esbuild overrides a package with an unnamed manifest', async () => {
    await install(
      root,
      'unnamed',
      { name: undefined, main: 'index.js' },
      {
        'index.js': "module.exports = 'original'",
      },
    );
    const source = "import value from 'unnamed'; globalThis.result = value";
    assert.equal(await run(builds.esbuild, source, { unnamed: './adapter.mjs' }), 'adapter');
  });

  for (const [name, build, condition] of [
    ['Rspack', builds.rspack, 'import'],
    ['esbuild', builds.esbuild, 'node'],
  ]) {
    await t.test(`${name} replaces a package with only the ${condition} export`, async () => {
      const manifest = { exports: { [condition]: './index.mjs' } };
      await install(root, 'legacy', manifest, { 'index.mjs': "export default 'original'" });
      const result = await run(build, "import value from 'legacy'; globalThis.result = value", {
        legacy: './adapter.mjs',
      });
      assert.equal(result, 'adapter');
    });
  }

  const main = { main: 'index.cjs' };
  await install(root, 'original', main, { 'index.cjs': "module.exports = 'original'" });

  await t.test(
    'esbuild resolves a require-only replacement for a CommonJS dependency',
    async () => {
      await install(root, 'consumer', main, {
        'index.cjs': "module.exports = require('original')",
      });
      const manifest = { exports: { require: './index.cjs' } };
      await install(root, 'require-only', manifest, {
        'index.cjs': "module.exports = 'require adapter'",
      });
      const result = await run(
        builds.esbuild,
        "import value from 'consumer'; globalThis.result = value",
        {
          original: 'require-only',
        },
      );
      assert.equal(result, 'require adapter');
    },
  );

  await t.test('esbuild uses the browser mapping of a replacement package entry', async () => {
    const manifest = { main: 'node.js', browser: { './node.js': './browser.js' } };
    await install(root, 'mapped', manifest, {
      'node.js': "throw new Error('Node-only implementation')",
      'browser.js': "module.exports = 'browser'",
    });
    const source = "import value from 'original'; globalThis.result = value";
    assert.equal(await run(builds.esbuild, source, { original: 'mapped' }), 'browser');
  });

  await install(root, 'caller', main, {
    'index.cjs': "module.exports = require('original')()",
  });
  const source = `
    import value from 'original'
    import transitive from 'caller'
    globalThis.result = [value(), require('original')(), transitive]
  `;
  for (const [target, manifest] of [
    ['dual-fields', { main: 'index.cjs', module: 'index.mjs' }],
    ['dual-exports', { exports: { import: './index.mjs', require: './index.cjs' } }],
  ]) {
    await install(root, target, manifest, {
      'index.cjs': "module.exports = () => 'require branch'",
      'index.mjs': "export default () => 'import branch'",
    });
    for (const name of ['esbuild', 'rspack']) {
      await t.test(`${name} distinguishes import and require of ${target}`, async () => {
        const result = await run(builds[name], source, { original: target });
        assert.deepEqual(Array.from(result), ['import branch', 'require branch', 'require branch']);
      });
    }
  }
});

test('esbuild watch selects a newly created higher-priority override', async (t) => {
  const root = await mkdtemp(join(import.meta.dirname, 'bundlers-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const entry = join(root, 'worker.js');
  await writeFile(entry, "import value from 'source'; globalThis.result = value");
  await install(root, 'source', { main: 'index.js' }, { 'index.js': "export default 'source'" });
  const dir = join(root, 'adapters');
  await mkdir(dir);
  await writeFile(join(dir, 'shim.ts'), "export default 'typescript'");

  let next = Promise.withResolvers();
  const context = await esbuildContext({
    entryPoints: [entry],
    bundle: true,
    write: false,
    plugins: [
      phinbel.esbuild({ root, overrides: { source: './adapters/shim' } }),
      {
        name: 'watch-results',
        setup(build) {
          build.onEnd((result) => next.resolve(result));
        },
      },
    ],
  });
  async function check(expected) {
    const timeout = setTimeout(() => next.reject(new Error('esbuild watch timed out')), 20_000);
    const result = await next.promise.finally(() => clearTimeout(timeout));
    next = Promise.withResolvers();
    assert.deepEqual(result.errors, []);
    const scope = {};
    runInNewContext(result.outputFiles[0].text, scope);
    assert.equal(scope.result, expected);
  }
  try {
    await context.watch();
    await check('typescript');
    // The selected .ts file is unchanged. Only the previously absent .js appears.
    await writeFile(join(dir, 'shim.js'), "export default 'javascript'");
    await check('javascript');
  } finally {
    await context.dispose();
  }
});

test('Rspack preserves a CommonJS-only alias when replacing an ESM import', async (t) => {
  const root = await mkdtemp(join(import.meta.dirname, 'bundlers-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, 'package.json'), '{}');
  const entry = join(root, 'worker.js');
  await writeFile(
    entry,
    `
    import crc from 'fast-crc32c'
    const aliased = require('fast-crc32c')
    globalThis.result = [crc.calculate('123456789'), aliased.calculate('123456789')]
  `,
  );
  const shim = join(root, 'shim.cjs');
  await writeFile(shim, "exports.calculate = () => 'configured alias'");
  const code = await builds.rspack(
    entry,
    { root },
    {
      byDependency: { commonjs: { alias: { 'fast-crc32c': shim } } },
    },
  );
  const context = { Buffer };
  runInNewContext(code, context);
  assert.deepEqual(Array.from(context.result), [0xe3069283, 'configured alias']);
});

test('Rspack honors edge-specific aliases and reports the matching override once per edge', async (t) => {
  const root = await mkdtemp(join(import.meta.dirname, 'bundlers-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, 'package.json'), '{}');
  const entry = join(root, 'worker.js');
  await writeFile(
    entry,
    `
    import value from 'source'
    globalThis.result = [value, require('source')]
  `,
  );
  for (const name of ['source', 'replacement']) {
    await install(
      root,
      name,
      { exports: { import: './i.mjs', require: './r.cjs' } },
      {
        'i.mjs': `export default '${name} import'`,
        'r.cjs': `module.exports = '${name} require'`,
      },
    );
  }
  const overrides = { source: 'replacement', unused: './absent.cjs' };
  async function run(options, resolve) {
    const findings = [];
    const code = await builds.rspack(
      entry,
      {
        root,
        overrides,
        ...options,
        onFinding(f) {
          findings.push(f);
        },
      },
      resolve,
    );
    const ctx = {};
    runInNewContext(code, ctx);
    return { result: Array.from(ctx.result), findings };
  }
  const custom = await run(
    {},
    { byDependency: { esm: { mainFields: ['worker'] }, commonjs: { mainFields: [] } } },
  );
  assert.deepEqual(custom.result, ['replacement import', 'replacement require']);
  const audit = await run({ mode: 'audit' });
  assert.deepEqual(audit.result, ['source import', 'source require']);
  assert.equal(audit.findings.length, 2);
  for (const f of audit.findings) {
    assert.equal(f.importer, entry);
    assert.equal(f.replacement, join(root, 'node_modules/replacement', basename(f.resolved)));
  }
  const excluded = await run({ exclude: ['source'] });
  assert.deepEqual(excluded.result, audit.result);
  assert.deepEqual(excluded.findings, []);
  const ignored = await run({}, { byDependency: { commonjs: { alias: { source: false } } } });
  assert.equal(ignored.result[0], 'replacement import');
  assert.deepEqual(Object.keys(ignored.result[1]), []);
  assert.equal(ignored.findings.length, 1);
  assert.equal(ignored.findings[0].resolved, join(root, 'node_modules/source/i.mjs'));
  const aliased = await run(
    {},
    {
      byDependency: {
        esm: { alias: { source: join(root, 'node_modules/source/i.mjs') + '?special' } },
      },
    },
  );
  assert.deepEqual(aliased.result, ['source import', 'replacement require']);
  assert.equal(aliased.findings.length, 1);
  assert.equal(aliased.findings[0].resolved, join(root, 'node_modules/source/r.cjs'));
});

test('Rspack watch follows moved import and require exports without restarting', async (t) => {
  const root = await mkdtemp(join(import.meta.dirname, 'bundlers-#'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, 'package.json'), '{}');
  const entry = join(root, 'worker.js');
  await writeFile(
    entry,
    `
    import value from 'source'
    globalThis.result = [value(), require('source')()]
  `,
  );
  await install(root, 'source', { main: 'index.cjs' }, { 'index.cjs': 'module.exports = () => 0' });
  const adapter = (version) => ({
    exports: { import: `./${version}.mjs`, require: `./${version}.cjs` },
  });
  const files = (version) => ({
    [`${version}.mjs`]: `export default () => '${version} import'`,
    [`${version}.cjs`]: `module.exports = () => '${version} require'`,
  });
  const pkg = await install(root, 'adapter', adapter('old'), {
    ...files('old'),
    ...files('latest'),
  });
  const manifest = join(pkg, 'package.json');
  const output = join(root, 'dist');
  const compiler = rspack({
    context: root,
    mode: 'development',
    devtool: false,
    target: 'webworker',
    entry,
    output: { path: output, filename: 'worker.js' },
    plugins: [phinbel.rspack({ root, overrides: { source: 'adapter' } })],
  });

  // Deliver one change set after all writes instead of racing filesystem events.
  let next = Promise.withResolvers();
  const watching = compiler.watch({ ignored: /.*/ }, (error, stats) => {
    if (error) next.reject(error);
    else next.resolve(stats);
  });
  async function check(version) {
    const timeout = setTimeout(() => next.reject(new Error('Rspack watch timed out')), 20_000);
    const stats = await next.promise.finally(() => clearTimeout(timeout));
    assert.ok(!stats.hasErrors(), stats.toString({ all: false, errors: true }));
    assert.ok(stats.compilation.fileDependencies.has(manifest));
    const ctx = {};
    runInNewContext(await readFile(join(output, 'worker.js'), 'utf8'), ctx);
    assert.deepEqual(Array.from(ctx.result), [`${version} import`, `${version} require`]);
  }
  try {
    await check('old');
    await install(root, 'adapter', adapter('new'), files('new'));
    const removed = new Set([join(pkg, 'old.mjs'), join(pkg, 'old.cjs')]);
    for (const file of removed) await rm(file);
    next = Promise.withResolvers();
    watching.invalidateWithChangesAndRemovals(
      new Set([manifest, join(pkg, 'new.mjs'), join(pkg, 'new.cjs')]),
      removed,
    );
    await check('new');
    // Changing just the manifest must work even when the old files still exist.
    await install(root, 'adapter', adapter('latest'), {});
    next = Promise.withResolvers();
    watching.invalidateWithChangesAndRemovals(new Set([manifest]), new Set());
    await check('latest');
  } finally {
    await promisify(watching.close.bind(watching))();
    await promisify(compiler.close.bind(compiler))();
  }
});

test('Rollup respects aliases and externals applied to the file selected by node-resolve', async (t) => {
  const root = await mkdtemp(join(import.meta.dirname, 'bundlers-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const input = join(root, 'worker.mjs');
  const alias = join(root, 'alias.mjs');
  const original = fileURLToPath(import.meta.resolve('@node-rs/crc32'));
  await writeFile(input, "import {crc32} from '@node-rs/crc32'; globalThis.result = crc32('abc')");
  await writeFile(alias, "export const crc32 = () => 'explicit alias'");
  for (const external of [false, true]) {
    const findings = [];
    const bundle = await rollup({
      input,
      external: (id, importer, resolved) => external && resolved && id === original,
      plugins: [
        rollupPlugin({ onFinding: (finding) => findings.push(finding) }),
        {
          name: 'alias',
          resolveId(id) {
            if (!external && id === original) return alias;
          },
        },
        nodeResolve(),
        commonjs(),
      ],
    });
    try {
      const { output } = await bundle.generate({ format: 'es' });
      assert.deepEqual(findings, []);
      if (external) assert.deepEqual(output[0].imports, ['@node-rs/crc32']);
      else {
        const context = {};
        runInNewContext(output[0].code, context);
        assert.equal(context.result, 'explicit alias');
      }
    } finally {
      await bundle.close();
    }
  }
});
