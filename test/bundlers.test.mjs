import assert from 'node:assert/strict';
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { registerHooks } from 'node:module';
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
import phinbel, { rules as phinbelRules } from 'phinbel';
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
  async esbuild(entry, options, logLevel) {
    const result = await esbuild({
      logLevel,
      absWorkingDir: dirname(entry),
      entryPoints: [entry],
      bundle: true,
      write: false,
      conditions: ['workerd'],
      plugins: [esbuildPlugin(options)],
    });
    return result.outputFiles[0].text;
  },
  async vite(entry, options, logLevel = 'error') {
    const result = await vite({
      root: dirname(entry),
      configFile: false,
      logLevel,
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
  async rollup(entry, options, onwarn) {
    return generate(
      await rollup({
        input: entry,
        onwarn,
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
  async rsbuild(entry, options, logLevel = 'error') {
    const root = dirname(entry);
    const instance = await createRsbuild({
      cwd: root,
      rsbuildConfig: {
        logLevel,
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

test('sse4_crc32 binds node:stream in a Worker even when it is external', async (t) => {
  const root = await mkdtemp(join(import.meta.dirname, 'bundlers-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const input = join(root, 'worker.mjs');
  await writeFile(
    input,
    `
    import crc from 'sse4_crc32'
    export default { async fetch() {
      const sink = crc.fromStream({ pipe: out => out }, crc.calculate('123'))
      const done = new Promise((resolve, reject) => sink.once('finish', resolve).once('error', reject))
      sink.write('456')
      sink.end('789')
      await done
      return Response.json([crc.calculate('123456789'), sink.crc])
    } }
  `,
  );
  // A reduced registry must work without the native zlib rule also importing streams.
  const options = {
    nodeCompat: true,
    mode: 'strict',
    registry: { rules: phinbelRules.filter(({ name }) => name === 'sse4_crc32') },
  };
  for (const external of [[], ['node:stream']]) {
    for (const host of ['esbuild', 'rolldown', 'vite']) {
      await t.test(host + (external.length ? ' external' : ' default'), async () => {
        let code;
        if (host === 'esbuild') {
          const result = await esbuild({
            entryPoints: [input],
            platform: 'browser',
            format: 'esm',
            bundle: true,
            write: false,
            plugins: [esbuildPlugin(options)],
            external,
          });
          code = result.outputFiles[0].text;
        } else if (host === 'rolldown') {
          const bundle = await rolldown({
            input,
            platform: 'browser',
            external,
            plugins: [rolldownPlugin(options)],
          });
          try {
            code = (await bundle.generate({ format: 'esm' })).output[0].code;
          } finally {
            await bundle.close();
          }
        } else {
          const result = await vite({
            root,
            configFile: false,
            logLevel: 'error',
            plugins: [vitePlugin(options)],
            ssr: { target: 'webworker', noExternal: true },
            build: { ssr: input, write: false, minify: false, rolldownOptions: { external } },
          });
          code = result.output[0].code;
        }
        assert.doesNotMatch(code, /require\(["']node:stream["']\)/);
        const expected = {
          status: 200,
          body: JSON.stringify([0xe3069283, 0xe3069283]),
        };
        assert.deepEqual(await request(code), expected);
        // v1 has node:stream but no process.getBuiltinModule to patch a
        // leftover require at run time.
        if (external.length)
          assert.deepEqual(await request(code, ['nodejs_compat', 'no_nodejs_compat_v2']), expected);
      });
    }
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

test('bundlers restore absent XZ wrappers for ESM and nested require on plain Workers', async (t) => {
  const root = await mkdtemp(join(import.meta.dirname, 'bundlers-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const name = 'node-liblzma';
  await install(root, name, { version: '1.1.5', main: './lib/lzma.js' }, {});
  const legacy = await install(
    root,
    'consumer',
    { main: 'index.cjs' },
    {
      'index.cjs': "module.exports = require('node-liblzma')",
    },
  );
  await install(legacy, name, { version: '0.4.5-1', main: './lib/XzStream.js' }, {});
  const entry = join(root, 'main.mjs');
  await writeFile(
    entry,
    `
    import {xzSync, unxzSync} from 'node-liblzma'
    import old from 'consumer'
    globalThis.result = () => [
      old.unxzSync(xzSync('☕')).toString(),
      unxzSync(old.xzSync('classic')).toString()
    ]
  `,
  );
  for (const [host, build] of Object.entries(builds)) {
    await t.test(host, async () => {
      const found = [];
      const code = await build(entry, {
        nodeCompat: false,
        mode: 'strict',
        onFinding: (f) => found.push(f),
      });
      assert.deepEqual(
        found
          .filter((f) => f.source === name && f.action === 'replace')
          .map((f) => f.version)
          .sort(),
        ['0.4.5-1', '1.1.5'],
      );
      assert.deepEqual(
        await request(
          code + '\nexport default { fetch() { return Response.json(globalThis.result()) } }',
          [],
        ),
        { status: 200, body: '["☕","classic"]' },
      );
    });
  }
});

test('an explicit alias to a hoisted XZ entry wins over missing wrapper recovery', async (t) => {
  const root = await mkdtemp(join(import.meta.dirname, 'bundlers-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const app = join(root, 'app');
  const name = 'node-liblzma';
  const main = './lib/lzma.js';
  const parent = await install(root, name, { version: '0.0.0-test', main, type: 'module' }, {});
  await mkdir(join(parent, 'lib'));
  await writeFile(join(parent, main), 'export const marker = "explicit-parent"');
  const local = await install(app, name, { version: '1.1.4', main }, {});
  const entry = join(app, 'main.mjs');
  await writeFile(entry, "import * as api from 'node-liblzma'; globalThis.result = api.marker");
  const alias = { [name]: join(parent, main) };
  const options = { nodeCompat: false, mode: 'strict' };
  const plugin = { name: 'app-alias', resolveId: (id) => alias[id] };
  const cases = {
    esbuild: async () =>
      (
        await esbuild({
          entryPoints: [entry],
          bundle: true,
          write: false,
          alias,
          plugins: [esbuildPlugin(options)],
        })
      ).outputFiles[0].text,
    rollup: async () =>
      generate(
        await rollup({ input: entry, plugins: [rollupPlugin(options), plugin, nodeResolve()] }),
      ),
    rolldown: async () =>
      generate(
        await rolldown({ input: entry, resolve: { alias }, plugins: [rolldownPlugin(options)] }),
      ),
    vite: async () =>
      (
        await vite({
          root: app,
          configFile: false,
          logLevel: 'error',
          resolve: { alias },
          ssr: { target: 'webworker', noExternal: true },
          build: { ssr: entry, write: false, rolldownOptions: { output: { format: 'iife' } } },
          plugins: [vitePlugin({ ...options, environments: ['ssr'] })],
        })
      ).output[0].code,
    webpack: () => builds.webpack(entry, options, { alias }),
    rspack: () => builds.rspack(entry, options, { alias }),
  };
  for (const [host, build] of Object.entries(cases)) {
    const context = {};
    runInNewContext(await build(), context);
    assert.equal(context.result, 'explicit-parent', host);
  }
  // Without an alias, the missing wrapper and its manifest must be watched.
  const bundle = await rollup({
    input: entry,
    plugins: [rollupPlugin(options), nodeResolve(), commonjs()],
  });
  try {
    assert.ok(bundle.watchFiles.includes(join(local, main)));
    assert.ok(bundle.watchFiles.includes(join(local, 'package.json')));
  } finally {
    await bundle.close();
  }
});

test('repeated Worker probes leave stateful Vite aliases to the host', async () => {
  const { resolveId } = vitePlugin({ nodeCompat: false });
  for (const [source, find] of [
    ['node-liblzma', /^node-liblzma$/g],
    ['node:buffer', /^node:buffer$/y],
  ]) {
    const alias = [{ find, replacement: './shim.js' }];
    const host = {
      environment: { config: { resolve: { alias } } },
      resolve: () => assert.fail('Phinbel must not probe an explicit alias'),
    };
    for (const index of [0, 3, 0]) {
      find.lastIndex = index;
      assert.equal(await resolveId.handler.call(host, source, import.meta.filename, {}), undefined);
      assert.equal(find.lastIndex, index);
    }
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

test('webpack and Rspack defer Worker metadata until a matching loader or import', async (t) => {
  const root = await mkdtemp(join(import.meta.dirname, 'bundlers-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const entry = join(root, 'worker.js');
  await writeFile(join(root, 'wrangler.toml'), 'compatibility_date = "2025-01-01"');
  await writeFile(join(root, 'plain.js'), 'export default 1');
  await writeFile(entry, "import value from './plain.js'; globalThis.result = value");
  const loads = [];
  const hooks = registerHooks({
    resolve(id, context, next) {
      if (id === 'smol-toml' && context.parentURL?.endsWith('/dist/wrangler.js')) loads.push(id);
      return next(id, context);
    },
  });
  t.after(() => hooks.deregister());
  for (const build of [builds.webpack, builds.rspack]) await build(entry);
  assert.deepEqual(loads, []);

  // No bare package import. The matched file alone must trigger inference.
  const pkg = await install(root, 'ssh2', { version: '1.17.0' }, {});
  await mkdir(join(pkg, 'lib'));
  await writeFile(join(pkg, 'lib/agent.js'), 'globalThis.result = 2');
  await writeFile(entry, "import './node_modules/ssh2/lib/agent.js'");
  for (const build of [builds.webpack, builds.rspack]) {
    const findings = [];
    await build(entry, { onFinding: (finding) => findings.push(finding) });
    assert.deepEqual(
      findings.map((f) => [f.source, f.action]),
      [['ssh2', 'unsupported']],
    );
  }
  assert.ok(loads.length > 0);
});

test('only the verified SFTP root bridges the module.exports export for require', async (t) => {
  const root = await mkdtemp(join(import.meta.dirname, 'bundlers-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const name = 'ssh2-sftp-client';
  const dir = join(root, 'node_modules', name);
  const entry = join(root, 'entry.mjs');
  await mkdir(join(dir, 'src'), { recursive: true });
  const source = `
    class SftpClient { version = 'fixture' }
    export default SftpClient;
    export { SftpClient as 'module.exports' };
  `;
  await writeFile(join(dir, 'src/index.js'), source);
  await writeFile(join(dir, 'src/other.js'), source);
  await writeFile(
    join(root, 'consumer.cjs'),
    `
    const Required = require('ssh2-sftp-client')
    module.exports = [Required, require('ssh2-sftp-client/src/other.js')]
  `,
  );
  await writeFile(
    entry,
    `
    import Client from 'ssh2-sftp-client'
    import pair from './consumer.cjs'
    const [Required, other] = pair
    globalThis.result = [typeof Required, Required === Client, typeof other].join(',')
  `,
  );
  for (const nameOfHost of ['esbuild', 'rspack', 'rsbuild']) {
    await t.test(nameOfHost, async () => {
      for (const [version, options, expected] of [
        ['13.0.1', {}, 'function,true,object'],
        ['13.0.1', { mode: 'audit' }, 'object,false,object'],
        ['13.0.1', { exclude: [name] }, 'object,false,object'],
        ['13.0.2', {}, 'object,false,object'],
      ]) {
        await writeFile(
          join(dir, 'package.json'),
          JSON.stringify({
            name,
            version,
            main: 'src/index.js',
            type: 'module',
          }),
        );
        const code = await builds[nameOfHost](entry, { nodeCompat: true, ...options });
        const context = {};
        runInNewContext(code, context);
        assert.equal(
          context.result,
          expected,
          nameOfHost + ' ' + version + JSON.stringify(options),
        );
      }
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

test('Rspack and Rsbuild keep unrelated imports out of JS resolution hooks', async (t) => {
  const root = await mkdtemp(join(import.meta.dirname, 'bundlers-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const entry = join(root, 'worker.js');
  await writeFile(
    entry,
    "import x from 'plain'; import y from './local.js'; globalThis.result=x+y",
  );
  await writeFile(join(root, 'local.js'), 'export default 4');
  await install(root, 'plain', { main: 'index.js' }, { 'index.js': 'module.exports=8' });
  // Check registrations instead of timing a build on a busy test machine.
  const hooks = [];
  const inspect = {
    apply(compiler) {
      compiler.hooks.compile.tap('inspect', ({ normalModuleFactory }) => {
        compiler.hooks.make.tap('inspect', () => {
          const { externals } = compiler.options;
          const list = Array.isArray(externals) ? externals : [externals];
          hooks.push([
            list.some((e) => typeof e === 'function'),
            normalModuleFactory.hooks.resolve.taps.some((tap) => tap.name === 'phinbel'),
          ]);
        });
      });
    },
  };
  const path = join(root, 'out');
  const stats = await promisify(rspack)({
    mode: 'development',
    context: root,
    entry,
    target: 'webworker',
    devtool: false,
    output: { path, filename: 'worker.js' },
    plugins: [rspackPlugin(), inspect],
  });
  assert.ok(!stats.hasErrors(), stats.toString({ all: false, errors: true }));
  const app = await createRsbuild({
    cwd: root,
    rsbuildConfig: {
      logLevel: 'error',
      source: { entry: { worker: entry } },
      output: { target: 'web-worker' },
      plugins: [
        rsbuildPlugin(),
        {
          name: 'inspect',
          setup(api) {
            api.modifyRspackConfig((config) => {
              config.plugins.push(inspect);
            });
          },
        },
      ],
    },
  });
  await (await app.build()).close();
  assert.deepEqual(hooks, [
    [false, false],
    [false, false],
  ]);
});

test('Rspack filters exact requests without redirecting optional requires or URLs', async (t) => {
  const root = await mkdtemp(join(import.meta.dirname, 'bundlers-#'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, 'package.json'), '{}');
  await install(
    root,
    'bufferutil',
    {
      version: '4.3.0',
      exports: {
        '.': { import: './index.js', require: './missing.cjs', default: './asset.txt' },
        './other': './other.cjs',
      },
    },
    {
      'index.js': 'module.exports=41',
      'fallback.js': 'module.exports=42',
      'asset.txt': 'asset',
      'other.cjs': 'module.exports=33',
    },
  );
  await writeFile(
    join(root, 'entry.js'),
    `
    import value from 'bufferutil';
    let optional = 'missing';
    try { optional = require('bufferutil') } catch {}
    globalThis.result=[value, optional,require('bufferutil/other'),new URL('bufferutil',import.meta.url).pathname];
  `,
  );
  const path = join(root, 'dist');
  const stats = await promisify(rspack)({
    mode: 'development',
    devtool: false,
    context: root,
    target: 'webworker',
    entry: './entry.js',
    plugins: [rspackPlugin()],
    output: {
      path,
      filename: 'worker.js',
      publicPath: 'https://example.org/',
      assetModuleFilename: '[name][ext]',
    },
  });
  assert.ok(!stats.hasErrors(), stats.toString({ all: false, errors: true }));
  const warnings = stats.toString({ all: false, warnings: true });
  assert.match(warnings, /Can't resolve 'bufferutil'/);
  assert.doesNotMatch(warnings, /\0phinbel/);
  const scope = { URL, self: { location: 'https://example.org/app' } };
  runInNewContext(await readFile(join(path, 'worker.js'), 'utf8'), scope);
  assert.deepEqual(Array.from(scope.result), [42, 'missing', 33, '/asset.txt']);
});

test('Rspack respects project externals and rewrites installed by a compilation hook', async (t) => {
  const root = await mkdtemp(join(import.meta.dirname, 'bundlers-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(
    join(root, 'entry.js'),
    "import value from 'bufferutil'; globalThis.result=value",
  );
  await writeFile(join(root, 'custom.cjs'), 'module.exports=25');
  await install(
    root,
    'bufferutil',
    { version: '4.3.0', main: 'index.js' },
    { 'index.js': 'module.exports=16', 'fallback.js': 'module.exports=17' },
  );
  const path = join(root, 'dist');
  const rewrite = (hook, order) => ({
    apply(compiler) {
      compiler.hooks.thisCompilation.tap('project', (_, { normalModuleFactory }) => {
        const target = normalModuleFactory.hooks[hook];
        const redirect = (data) => {
          if (data.request === 'bufferutil') data.request = './custom.cjs';
        };
        if (order === 'intercept') target.intercept({ call: redirect });
        else target.tap({ name: 'project', ...order }, redirect);
      });
    },
  });
  for (const [externals, plugins, expected] of [
    [{ bufferutil: 'var 18' }, [], 18],
    [undefined, [rewrite('beforeResolve')], 25],
    [undefined, [rewrite('factorize')], 25],
    [undefined, [rewrite('resolve', { stage: -100 })], 25],
    [undefined, [rewrite('resolve', { before: 'phinbel' })], 25],
    [undefined, [rewrite('resolve', { before: ['phinbel', 'other'] })], 25],
    [undefined, [rewrite('resolve', { stage: 10, before: 'phinbel' })], 25],
    [undefined, [rewrite('resolve', 'intercept')], 25],
    [
      undefined,
      [
        rewrite('resolve', { before: 'phinbel' }),
        rewrite('resolve', { name: 'early', before: 'project' }),
      ],
      25,
    ],
    [undefined, [rewrite('resolve')], 17],
  ]) {
    const stats = await promisify(rspack)({
      mode: 'development',
      devtool: false,
      context: root,
      entry: './entry.js',
      target: 'webworker',
      externals,
      plugins: [rspackPlugin(), ...plugins],
      output: { path, filename: 'worker.js' },
    });
    assert.ok(!stats.hasErrors(), stats.toString({ all: false, errors: true }));
    const scope = {};
    runInNewContext(await readFile(join(path, 'worker.js'), 'utf8'), scope);
    assert.equal(scope.result, expected);
  }
});

test('Rspack warns only for unsupported branches that are used', async (t) => {
  const root = await mkdtemp(join(import.meta.dirname, 'bundlers-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, 'package.json'), '{}');
  await install(
    root,
    'bufferutil',
    { version: '4.3.0', exports: { import: './alternate.js', require: './index.js' } },
    { 'alternate.js': 'module.exports=1', 'index.js': 'module.exports=2' },
  );
  const warnings = [];
  t.mock.method(console, 'warn', (text) => warnings.push(text));
  const entry = join(root, 'entry.js');
  await writeFile(entry, "import value from 'bufferutil'; globalThis.result=value");
  await builds.rspack(entry);
  assert.deepEqual(warnings, []);
  await writeFile(
    entry,
    "import value from 'bufferutil'; globalThis.result=[value,require('bufferutil')]",
  );
  await builds.rspack(entry);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /unsupported bufferutil@4\.3\.0 .*fallback\.js/);
});

test('Rspack stops checking modules after accounting for real unsupported requests', async (t) => {
  const root = await mkdtemp(join(import.meta.dirname, 'bundlers-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, 'package.json'), '{}');
  await install(
    root,
    'sharp',
    { version: '1.0.0', main: 'index.js' },
    {
      'index.js': 'module.exports=1',
    },
  );
  const warnings = [];
  t.mock.method(console, 'warn', (text) => warnings.push(text));
  const loader = join(root, 'variant.cjs');
  await writeFile(join(root, 'source.js'), '');
  await writeFile(
    loader,
    `
    module.exports = function() {
      return this.resourceQuery === '?cjs' ? "module.exports=require('sharp')"
        : "import value from 'sharp';export default value";
    };
  `,
  );

  // An unused speculative finding must not exhaust the module iterator.
  let exhausted;
  function* tracked(modules) {
    exhausted = false;
    yield* modules;
    exhausted = true;
  }
  const inspect = {
    apply(compiler) {
      compiler.hooks.thisCompilation.tap('inspect', (compilation) => {
        compilation.hooks.finishModules.intercept({
          register(tap) {
            if (tap.name !== 'phinbel') return tap;
            return { ...tap, fn: (modules) => tap.fn(tracked(modules)) };
          },
        });
      });
    },
  };
  for (const [code, count] of [
    ["import value from 'sharp';globalThis.result=value", 1],
    // Different resource queries can share an issuer path and use different formats.
    ["import a from './source.js?esm';import b from './source.js?cjs';globalThis.result=[a,b]", 2],
  ]) {
    warnings.length = 0;
    exhausted = undefined;
    await writeFile(join(root, 'entry.js'), code);
    const stats = await promisify(rspack)({
      context: root,
      entry: './entry.js',
      target: 'webworker',
      mode: 'development',
      devtool: false,
      module: { rules: [{ test: /source\.js$/, loader }] },
      plugins: [rspackPlugin(), inspect],
    });
    assert.ok(!stats.hasErrors(), stats.toString({ all: false, errors: true }));
    assert.equal(warnings.length, count);
    assert.equal(exhausted, false);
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

test('Rspack picks up a missing fallback when it appears during watch', async (t) => {
  const root = await mkdtemp(join(import.meta.dirname, 'bundlers-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const pkg = await install(
    root,
    'bufferutil',
    { version: '4.3.0', main: 'index.js' },
    {
      'index.js': 'module.exports=1',
    },
  );
  const fallback = join(pkg, 'fallback.js');
  await writeFile(
    join(root, 'worker.js'),
    "import value from 'bufferutil';globalThis.result=value",
  );
  const warnings = [];
  t.mock.method(console, 'warn', (text) => warnings.push(text));
  const path = join(root, 'out');
  const compiler = rspack({
    context: root,
    target: 'webworker',
    entry: './worker.js',
    mode: 'development',
    devtool: false,
    output: { path, filename: 'worker.js' },
    plugins: [rspackPlugin()],
  });
  let next = Promise.withResolvers();
  const watching = compiler.watch({ ignored: /.*/ }, (error, stats) => {
    if (error) next.reject(error);
    else next.resolve(stats);
  });
  const timer = setTimeout(() => next.reject(new Error('Rspack watch timed out')), 20000);
  try {
    for (const value of [1, 2]) {
      if (value === 2) {
        await writeFile(fallback, 'module.exports=2');
        next = Promise.withResolvers();
        watching.invalidateWithChangesAndRemovals(new Set([fallback]), new Set());
      }
      const stats = await next.promise;
      assert.ok(!stats.hasErrors(), stats.toString({ all: false, errors: true }));
      if (value === 1) assert.ok(stats.compilation.missingDependencies.has(fallback));
      const ctx = {};
      runInNewContext(await readFile(join(path, 'worker.js'), 'utf8'), ctx);
      assert.equal(ctx.result, value);
    }
    assert.equal(warnings.length, 1);
  } finally {
    clearTimeout(timer);
    await promisify(watching.close.bind(watching))();
    await promisify(compiler.close.bind(compiler))();
  }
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

test('Rollup skips unrelated files resolved by node-resolve, including after a probe', async (t) => {
  const root = await mkdtemp(join(import.meta.dirname, 'bundlers-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const input = join(root, 'worker.mjs');
  await install(
    root,
    'plain',
    { main: 'index.js' },
    { 'index.js': "import './child.js'", 'child.js': 'globalThis.result = 1' },
  );
  await install(root, 'legacy', { main: 'index.js' }, { 'index.js': 'throw new Error()' });
  await writeFile(join(root, 'shim.js'), "import 'plain'");
  for (const factory of [rollupPlugin, phinbel.rollup]) {
    const plugin = factory({ root, overrides: { legacy: './shim.js' } });
    const calls = [];
    const { handler } = plugin.resolveId;
    plugin.resolveId.handler = function (source, ...args) {
      calls.push(source);
      return handler.call(this, source, ...args);
    };
    for (const source of ['plain', 'legacy', 'plain']) {
      calls.length = 0;
      await writeFile(input, `import '${source}'`);
      const code = await generate(await rollup({ input, plugins: [plugin, nodeResolve()] }));
      assert.match(code, /globalThis\.result = 1/);
      assert.deepEqual(
        calls,
        source === 'legacy' ? [source, join(root, 'node_modules/legacy/index.js')] : [],
      );
    }
  }
});

test('Rollup keeps the file filter open until the last concurrent probe settles', async () => {
  const plugin = rollupPlugin({ configFile: false, nodeCompat: false });
  plugin.buildStart();
  const { resolveId } = plugin;
  const importer = join(import.meta.dirname, 'worker.js');
  const probe = (pending) =>
    resolveId.handler.call({ resolve: () => pending.promise }, 'fast-crc32c', importer, {});
  const first = Promise.withResolvers();
  const last = Promise.withResolvers();
  const a = probe(first);
  const b = probe(last);
  first.resolve({ id: 'fast-crc32c', external: true });
  await a;
  assert.ok(resolveId.filter.id.test(importer));
  last.reject(new Error('host failure'));
  await assert.rejects(b, /host failure/);
  assert.ok(!resolveId.filter.id.test(importer));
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

test('Worker bundlers recover the invalid Nano ID 3.1.14 export map', async (t) => {
  const root = await mkdtemp(join(import.meta.dirname, 'bundlers-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const input = join(root, 'worker.mjs');
  await install(
    root,
    'nanoid',
    {
      name: 'nanoid',
      version: '3.1.14',
      type: 'module',
      main: 'index.cjs',
      module: 'index.js',
      browser: { './index.js': './index.browser.js' },
      exports: {
        '.': {
          browser: './index.browser.js',
          require: './index.cjs',
          import: './index.js',
          types: 'index.d.ts',
        },
        'index.d.ts': 'index.d.ts',
      },
    },
    {
      'index.js': "throw new Error('Node entry')",
      'index.cjs': "throw new Error('CommonJS entry')",
      'index.browser.js': "throw new Error('old browser entry')",
    },
  );
  await writeFile(join(root, 'consumer.cjs'), "module.exports = require('nanoid').nanoid");
  await writeFile(
    input,
    `
    import { nanoid } from 'nanoid'
    import required from './consumer.cjs'
    globalThis.result = [nanoid(9).length, required(5).length].join(',')
  `,
  );
  for (const host of Object.keys(builds)) {
    await t.test(host, async () => {
      const code = await builds[host](
        input,
        { nodeCompat: false, mode: 'strict' },
        host === 'rollup' ? (warning) => assert.fail(warning.message) : undefined,
      );
      const sandbox = { crypto };
      runInNewContext(code, sandbox);
      assert.equal(sandbox.result, '9,5');
    });
  }
});

test('workerd-only hosts recover the browser export of crypto-random-string 5', async (t) => {
  const root = await mkdtemp(join(import.meta.dirname, 'bundlers-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const host of ['vite', 'rollup']) {
    for (const kind of ['import', 'require']) {
      await t.test(host + ' ' + kind, async () => {
        const entry = join(root, 'main.mjs');
        await writeFile(
          join(root, 'nested.cjs'),
          "module.exports=()=>require('crypto-random-string')",
        );
        await writeFile(
          entry,
          (kind === 'import'
            ? "import * as api from 'crypto-random-string'"
            : "import load from './nested.cjs'; const api=load()") +
            `
            globalThis.run = async () => {
              const value = api.cryptoRandomStringAsync({length:11})
              return [api.default({length:9}).length, typeof value.then, (await value).length]
            }`,
        );
        const findings = [];
        const code = await builds[host](entry, {
          mode: 'strict',
          onFinding: (f) => findings.push(f),
        });
        assert.ok(
          findings.some(
            (f) =>
              f.source === 'crypto-random-string' &&
              f.resolved.endsWith('browser.js') &&
              f.action === 'replace',
          ),
        );
        const result = await request(
          code + '\nexport default {async fetch(){return Response.json(await globalThis.run())}}',
          [],
        );
        assert.deepEqual(result, { status: 200, body: '[9,"function",11]' });
      });
    }
  }
});

test('Rollup warns only for genuine resolution failures while recovering verified exports', async (t) => {
  const root = await mkdtemp(join(import.meta.dirname, 'bundlers-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const input = join(root, 'index.mjs');
  await legacyXz(root);
  await writeFile(join(root, 'c.cjs'), "module.exports = () => require('crypto-random-string')");
  await writeFile(
    input,
    `
    import make from 'crypto-random-string'
    import load from './c.cjs'
    import marker from './legacy/use.cjs'
    export default {async fetch(){
      const dynamic = await import('crypto-random-string')
      return Response.json([make({length:3}).length,load().default({length:4}).length,
       (await dynamic.cryptoRandomStringAsync({length:5})).length,marker])
    }}
  `,
  );
  for (const preserveSymlinks of [false, true]) {
    const bundle = await rollup({
      input,
      preserveSymlinks,
      onwarn(warning) {
        assert.fail(warning.message);
      },
      plugins: [
        rollupPlugin({ mode: 'strict' }),
        nodeResolve({ exportConditions: ['workerd'] }),
        commonjs(),
      ],
    });
    try {
      const { output } = await bundle.generate({ format: 'es', inlineDynamicImports: true });
      assert.deepEqual(output[0].imports, []);
      assert.deepEqual(output[0].dynamicImports, []);
      assert.deepEqual(await request(output[0].code, []), {
        status: 200,
        body: '[3,4,5,"legacy-xz"]',
      });
    } finally {
      await bundle.close();
    }
  }
});

test('Rollup leaves other warnings, unresolved copies and valid host entries intact', async (t) => {
  const root = await mkdtemp(join(import.meta.dirname, 'bundlers-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const input = join(root, 'main.mjs');
  const name = 'crypto-random-string';
  const nested = join(root, 'other');
  await mkdir(nested);
  await install(
    nested,
    name,
    {
      version: '5.0.1',
      type: 'module',
      exports: { types: './index.d.ts', browser: './browser.js', node: './index.js' },
    },
    { 'browser.js': 'export default 123' },
  );
  await writeFile(join(nested, 'index.mjs'), "export {default} from 'crypto-random-string'");
  await writeFile(
    input,
    "export {default as a} from 'crypto-random-string';export {default as b} from './other/index.mjs'",
  );
  const warnings = [];
  const bundle = await rollup({
    input,
    onwarn: (log) => warnings.push(log),
    plugins: [
      rollupPlugin(),
      {
        name: 'independent',
        buildStart() {
          this.warn('Keep this warning');
        },
      },
      nodeResolve({ exportConditions: ['workerd'] }),
    ],
  });
  await bundle.close();
  assert.ok(
    warnings.some(
      (log) => log.plugin === 'independent' && log.message.includes('Keep this warning'),
    ),
  );
  const failed = warnings.filter((log) => log.plugin === 'node-resolve');
  assert.equal(failed.length, 1);
  assert.ok(failed[0].message.includes(join(nested, 'index.mjs')));
  assert.ok(warnings.some((log) => log.code === 'UNRESOLVED_IMPORT'));

  await writeFile(input, "export {default} from 'crypto-random-string'");
  for (const options of [{ mode: 'audit' }, { exclude: [name] }, { registry: false }]) {
    const logs = [];
    const unhandled = await rollup({
      input,
      onwarn: (w) => logs.push(w),
      plugins: [rollupPlugin(options), nodeResolve()],
    });
    await unhandled.close();
    assert.ok(logs.some((w) => w.plugin === 'node-resolve'));
  }
  for (const condition of ['node', 'browser']) {
    const findings = [];
    const resolved = await rollup({
      input,
      onwarn: (w) => assert.fail(w.message),
      plugins: [
        rollupPlugin({ onFinding: (f) => findings.push(f) }),
        nodeResolve({ exportConditions: [condition] }),
        commonjs(),
      ],
    });
    await resolved.close();
    assert.ok(
      findings.some((f) => f.resolved?.endsWith(condition === 'node' ? 'index.js' : 'browser.js')),
    );
  }
});

test('Rollup forwards the original exports warning if a later resolver handles the import or fails', async (t) => {
  const root = await mkdtemp(join(import.meta.dirname, 'bundlers-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const input = join(root, 'entry.mjs');
  const alias = join(root, 'alias.mjs');
  await writeFile(input, "export {default} from 'crypto-random-string'");
  await writeFile(alias, "export default 'resolved later'");
  for (const fail of [false, true]) {
    const warnings = [];
    const bundle = rollup({
      input,
      onwarn: (log) => warnings.push(log),
      plugins: [
        rollupPlugin(),
        nodeResolve({ exportConditions: ['workerd'] }),
        {
          name: 'late-resolver',
          resolveId: {
            order: 'post',
            handler(id) {
              if (id !== 'crypto-random-string') return;
              if (fail) throw new Error('Late resolution failed');
              return alias;
            },
          },
        },
      ],
    });
    if (fail) await assert.rejects(bundle, /Late resolution failed/);
    else {
      const build = await bundle;
      try {
        const { output } = await build.generate({ format: 'es' });
        assert.match(output[0].code, /resolved later/);
      } finally {
        await build.close();
      }
    }
    assert.equal(warnings.length, 1);
    assert.equal(warnings[0].plugin, 'node-resolve');
    assert.ok(warnings[0].message.includes(input));
  }
});

test('Worker bundlers detect a missing global Buffer without Wrangler and honor explicit options', async (t) => {
  const root = await mkdtemp(join(import.meta.dirname, 'bundlers-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const entry = join(root, 'entry.mjs');
  await writeFile(
    join(root, 'cloudflare.config.ts'),
    "export default {worker:{compatibilityDate:'2025-10-01'}}",
  );
  await writeFile(entry, "import crc from 'fast-crc32c';globalThis.crc=crc.calculate('123456789')");
  for (const [name, build] of Object.entries(builds)) {
    await t.test(name, async () => {
      const findings = [];
      const options = { root, mode: 'strict', onFinding: (f) => findings.push(f) };
      // Only the intentionally rejected build should omit its console error.
      const logLevel = ['esbuild', 'vite', 'rsbuild'].includes(name) ? 'silent' : undefined;
      await assert.rejects(build(entry, options, logLevel));
      assert.ok(findings.some((f) => f.source === 'fast-crc32c' && f.action === 'unsupported'));
      findings.length = 0;
      const code = await build(entry, { ...options, nodeCompat: true });
      assert.ok(findings.some((f) => f.source === 'fast-crc32c' && f.action === 'replace'));
      assert.deepEqual(
        await request(code + '\nexport default {fetch(){return Response.json(globalThis.crc)}}'),
        { status: 200, body: '3808858755' },
      );
    });
  }
});

test('v1 Worker builds avoid native bindings that cannot be loaded by the output format', async (t) => {
  const root = await mkdtemp(join(import.meta.dirname, 'bundlers-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const flags = ['nodejs_compat', 'no_nodejs_compat_v2'];
  const entry = join(root, 'worker.mjs');
  await writeFile(
    entry,
    `import {Buffer} from 'node:buffer'
     import {gzipSync,gunzipSync} from 'node:zlib'
     import crc from 'sse4_crc32'
     globalThis.run=async ()=>{
       const sink=crc.fromStream({pipe: out=>out}, crc.calculate('123'))
       const done=new Promise((resolve,reject)=>sink.once('finish',resolve).once('error',reject))
       sink.end('456789')
       await done
       return [Buffer.from(gunzipSync(gzipSync('ok'))).toString('hex'),sink.crc]
     }`,
  );
  // esbuild and Vite use IIFE output here. The webpack family loads native
  // modules via process.getBuiltinModule, which a v1 Worker lacks.
  for (const deploy of [
    'wrangler deploy --compatibility-date 2025-10-01 --compatibility-flags ' + flags.join(' '),
    'wrangler deploy --compatibility-flags nodejs_compat',
  ]) {
    await writeFile(join(root, 'package.json'), JSON.stringify({ scripts: { deploy } }));
    for (const name of ['esbuild', 'vite', 'webpack', 'rspack', 'rsbuild']) {
      const found = [];
      const output = await builds[name](entry, { mode: 'strict', onFinding: (f) => found.push(f) });
      for (const source of ['node:buffer', 'node:zlib']) {
        const hit = found.find((f) => f.source === source);
        assert.ok(hit, name + ' ' + source);
        assert.doesNotMatch(basename(hit.replacement), /^native/, name + ' ' + source);
      }
      const worker =
        output + '\nexport default {async fetch(){return Response.json(await globalThis.run())}}';
      assert.deepEqual(
        await request(worker, flags),
        { status: 200, body: JSON.stringify(['6f6b', 0xe3069283]) },
        name,
      );
    }
  }
});

test('a known IIFE cannot import node:stream even with explicit Node compatibility', async (t) => {
  const root = await mkdtemp(join(import.meta.dirname, 'bundlers-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const entry = join(root, 'worker.mjs');
  await writeFile(
    entry,
    "import crc from 'sse4_crc32';globalThis.sum = crc.calculate('123456789')",
  );
  for (const name of ['esbuild', 'vite']) {
    const output = await builds[name](entry, { nodeCompat: true, mode: 'strict' });
    const worker = output + '\nexport default {fetch(){return Response.json(globalThis.sum)}}';
    assert.deepEqual(await request(worker), { status: 200, body: String(0xe3069283) }, name);
  }
});

test('explicit Node compatibility does not give v1 Workers process.getBuiltinModule', async (t) => {
  const root = await mkdtemp(join(import.meta.dirname, 'bundlers-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const flags = ['nodejs_compat', 'no_nodejs_compat_v2'];
  await writeFile(
    join(root, 'wrangler.json'),
    JSON.stringify({ compatibility_date: '2025-10-01', compatibility_flags: flags }),
  );
  const entry = join(root, 'worker.mjs');
  await writeFile(
    entry,
    `import crc from 'sse4_crc32'
     import {Buffer} from 'node:buffer'
     globalThis.run = () => crc.calculate(Buffer.from('123456789'))`,
  );
  for (const name of ['webpack', 'rspack', 'rsbuild']) {
    await t.test(name, async () => {
      const output = await builds[name](entry, { nodeCompat: true, mode: 'strict' });
      const worker = output + '\nexport default {fetch(){return Response.json(globalThis.run())}}';
      assert.deepEqual(await request(worker, flags), { status: 200, body: '3808858755' });
    });
  }
});

test('esbuild checks surviving external Worker imports without a caller-supplied metafile', async (t) => {
  const root = await mkdtemp(join(import.meta.dirname, 'bundlers-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const entry = "export {basename} from 'node:path'";
  const build = (contents, options) =>
    esbuild({
      absWorkingDir: root,
      stdin: { contents, resolveDir: root },
      bundle: true,
      write: false,
      format: 'esm',
      platform: 'neutral',
      conditions: ['workerd'],
      external: ['node:*'],
      logLevel: 'silent',
      plugins: [esbuildPlugin()],
      ...options,
    });
  const unknown = await build(entry);
  assert.equal(unknown.warnings.length, 1);
  assert.match(unknown.warnings[0].text, /node:path.*nodeCompat/);
  for (const opts of [{ conditions: [] }, { plugins: [esbuildPlugin({ nodeCompat: true })] }]) {
    const result = await build(entry, opts);
    assert.deepEqual(result.warnings, []);
    assert.equal(result.metafile, undefined);
  }
  const unused = await build("const unused = () => import('node:path'); export const a = 1");
  assert.doesNotMatch(unused.outputFiles[0].text, /node:path/);
  assert.deepEqual(unused.warnings, []);
  await writeFile(join(root, 'path.js'), 'export const basename = () => "shim"');
  const shim = await build(entry, { alias: { 'node:path': './path.js' } });
  assert.doesNotMatch(shim.outputFiles[0].text, /node:path/);
  assert.deepEqual(shim.warnings, []);
  await writeFile(join(root, 'wrangler.toml'), 'compatibility_flags = ["nodejs_compat"]');
  const partial = await build(entry + "; export {readFile} from 'node:fs'");
  assert.equal(partial.warnings.length, 1);
  assert.match(partial.warnings[0].text, /node:fs/);
  assert.doesNotMatch(partial.warnings[0].text, /node:path/);
});

test('esbuild rechecks Worker metadata on rebuild and keeps non-Worker builds unchanged', async (t) => {
  const root = await mkdtemp(join(import.meta.dirname, 'bundlers-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const file = join(root, 'worker-configuration.d.ts');
  const settings = {
    absWorkingDir: root,
    entryPoints: ['main.js'],
    write: false,
    bundle: true,
    logLevel: 'silent',
    plugins: [esbuildPlugin({ mode: 'strict' })],
  };
  await writeFile(
    join(root, 'main.js'),
    "import crc from 'fast-crc32c';globalThis.crc=crc.calculate('123456789')",
  );
  const ctx = await esbuildContext({ ...settings, conditions: ['workerd'] });
  t.after(() => ctx.dispose());
  const before = await ctx.rebuild();
  assert.match(before.warnings[0].text, /global Buffer/);
  await writeFile(file, '// Runtime types generated with workerd@1.20261217.1 2025-10-01\n');
  await assert.rejects(ctx.rebuild(), /global Buffer/);
  assert.deepEqual((await esbuild(settings)).warnings, []);
  await writeFile(
    file,
    '// Runtime types generated with workerd@1.20261217.1 2025-10-01 nodejs_compat\n',
  );
  const after = await ctx.rebuild();
  assert.deepEqual(after.warnings, []);
  assert.deepEqual(
    await request(
      after.outputFiles[0].text +
        '\nexport default {fetch(){return Response.json(globalThis.crc)}}',
    ),
    { status: 200, body: '3808858755' },
  );
});
