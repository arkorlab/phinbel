import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { cp, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

import { cloudflare } from '@cloudflare/vite-plugin';
import { build } from 'esbuild';
import phinbel from 'phinbel';
import { createBuilder, createServer, resolveConfig } from 'vite';

import { config, request } from './workerd.mjs';

async function devProject(t) {
  const root = await mkdtemp(join(import.meta.dirname, 'worker-dev-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(
    join(root, 'cloudflare.config.ts'),
    'export default ' + JSON.stringify({ worker: { ...config, entrypoint: 'worker.js' } }),
  );
  return root;
}

async function devRequest(root, options, environments) {
  const server = await createServer({
    root,
    cacheDir: join(root, '.vite'),
    configFile: false,
    logLevel: 'error',
    server: { host: '127.0.0.1', port: 0 },
    environments,
    plugins: [
      phinbel.vite(options),
      cloudflare({ inspectorPort: false, persistState: false, types: { generate: false } }),
    ],
  });
  try {
    await server.listen();
    const response = await fetch(server.resolvedUrls.local[0]);
    assert.equal(response.status, 200);
    return await response.json();
  } finally {
    await server.close();
  }
}

test('Cloudflare Vite dev optimizes direct, linked and transitive packages before the first request', async (t) => {
  const root = await devProject(t);
  const dir = join(root, 'node_modules/consumer');
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, 'package.json'), '{"name":"consumer","main":"index.cjs"}');
  await writeFile(join(dir, 'index.cjs'), "module.exports = require('@chainsafe/fast-crc32c')");
  // Vite resolves workspace links to paths outside node_modules.
  const linked = join(root, 'packages/fast-crc32c');
  await cp(join(import.meta.dirname, '../node_modules/fast-crc32c'), linked, {
    recursive: true,
    dereference: true,
  });
  await symlink(linked, join(root, 'node_modules/fast-crc32c'), 'junction');
  await writeFile(
    join(root, 'worker.js'),
    `
    import crc from 'consumer'
    import linked from 'fast-crc32c'
    import {crc32} from 'crc-native'
    import {Client} from '@upstash/qstash'
    export default {fetch() {
      const bytes = Buffer.from('123456789')
      return Response.json([crc.calculate(bytes).toString(16), linked.calculate(bytes).toString(16),
        crc32(bytes).toString(16),
        typeof new Client({token:'fixture'}).publishJSON])
    }}
  `,
  );
  const found = new Set();
  const values = await devRequest(
    root,
    { onFinding: (row) => found.add(row.source) },
    { ssr: { optimizeDeps: { include: ['fast-crc32c'] } } },
  );
  assert.deepEqual(values, ['e3069283', 'e3069283', 'cbf43926', 'function']);
  assert.deepEqual([...found].sort(), [
    '@chainsafe/fast-crc32c',
    '@upstash/qstash',
    'crc-native',
    'fast-crc32c',
  ]);
});

test('Vite dev follows Worker export conditions for overrides and preserves subpaths', async (t) => {
  const root = await devProject(t);
  for (const [name, condition] of [
    ['workerd-only', 'workerd'],
    ['worker-only', 'worker'],
    ['child-only', 'workerd'],
  ]) {
    const dir = join(root, 'node_modules', name);
    await mkdir(dir, { recursive: true });
    await writeFile(
      join(dir, 'package.json'),
      JSON.stringify({
        name,
        exports: {
          '.': { [condition]: './selected.mjs', default: './fallback.mjs' },
          './child': './fallback.mjs',
          './shared': './selected.mjs',
        },
      }),
    );
    await writeFile(join(dir, 'selected.mjs'), "export default 'original'");
    await writeFile(join(dir, 'fallback.mjs'), "export default 'child'");
  }
  const subpaths = join(root, 'node_modules/subpaths');
  await mkdir(subpaths);
  await writeFile(
    join(subpaths, 'package.json'),
    '{"name":"subpaths","exports":{"./only":"./only.mjs"}}',
  );
  await writeFile(join(subpaths, 'only.mjs'), "export default 'only'");
  await writeFile(join(root, 'adapter.mjs'), "export default 'adapter'");
  await writeFile(
    join(root, 'worker.js'),
    `
    import first from 'workerd-only'
    import second from 'worker-only'
    import child from 'workerd-only/child'
    import only from 'subpaths/only'
    import shared from 'workerd-only/shared'
    import alone from 'child-only/shared'
    export default {fetch() { return Response.json([first, second, child, only, shared, alone]) }}
  `,
  );
  const values = await devRequest(root, {
    exclude: ['workerd-only/shared'],
    overrides: {
      'workerd-only': './adapter.mjs',
      'worker-only': './adapter.mjs',
      'child-only': './adapter.mjs',
      subpaths: './adapter.mjs',
    },
  });
  assert.deepEqual(values, ['adapter', 'adapter', 'child', 'only', 'original', 'original']);
});

test('Vite dev applies overrides to the copy selected by a nested optimizer include', async (t) => {
  const root = await devProject(t);
  const consumer = join(root, 'node_modules/consumer');
  await mkdir(consumer, { recursive: true });
  await writeFile(join(consumer, 'package.json'), '{"name":"consumer","main":"index.mjs"}');
  await writeFile(join(consumer, 'index.mjs'), "export {default} from 'driver'");
  for (const [parent, version] of [
    [root, '1.0.0'],
    [consumer, '2.0.0'],
  ]) {
    const dir = join(parent, 'node_modules/driver');
    await mkdir(dir, { recursive: true });
    await writeFile(
      join(dir, 'package.json'),
      JSON.stringify({ name: 'driver', version, exports: { workerd: './worker.mjs' } }),
    );
    await writeFile(join(dir, 'worker.mjs'), "export default 'original'");
  }
  await writeFile(join(root, 'adapter.mjs'), "export default 'adapter'");
  await writeFile(
    join(root, 'worker.js'),
    `import value from 'consumer'
     export default {fetch() { return Response.json(value) }}`,
  );
  const versions = new Set();
  const value = await devRequest(
    root,
    { overrides: { driver: './adapter.mjs' }, onFinding: (row) => versions.add(row.version) },
    { ssr: { optimizeDeps: { include: ['consumer > driver'], exclude: ['consumer'] } } },
  );
  assert.equal(value, 'adapter');
  assert.deepEqual([...versions], ['2.0.0']);
});

async function explicitDeps(root, include, options) {
  await writeFile(join(root, 'adapter.mjs'), "export default 'test-adapter'");
  const found = [];
  const server = await createServer({
    root,
    cacheDir: join(root, '.vite'),
    configFile: false,
    logLevel: 'error',
    environments: {
      ssr: {
        resolve: { conditions: ['workerd'] },
        optimizeDeps: { noDiscovery: true, include },
      },
    },
    plugins: [
      phinbel.vite({ ...options, onFinding: (row) => found.push([row.source, row.action]) }),
    ],
  });
  try {
    const optimizer = server.environments.ssr.depsOptimizer;
    await optimizer.init();
    return { found: found.sort(), optimized: optimizer.metadata.optimized };
  } finally {
    await server.close();
  }
}

test('Vite explicit optimization preserves exact imports in literal and glob includes', async (t) => {
  const root = await devProject(t);
  const name = '@fixture/driver_v1.0';
  const child = 'fast-crc32c/impls/js_crc32c.js';
  for (const source of [name, 'sharp']) {
    const dir = join(root, 'node_modules', source);
    await mkdir(dir, { recursive: true });
    await writeFile(
      join(dir, 'package.json'),
      JSON.stringify({
        name: source,
        exports: { '.': { workerd: './worker.mjs' }, './child': './worker.mjs' },
      }),
    );
    await writeFile(join(dir, 'worker.mjs'), "export default 'original'");
  }
  const include = [name, name + '/child', 'sharp', 'sharp/child', 'fast-crc32c/impls/js*.js'];
  const { found } = await explicitDeps(root, include, {
    nodeCompat: false,
    overrides: { [name]: './adapter.mjs', [child]: './adapter.mjs' },
  });
  assert.deepEqual(found, [
    [name, 'replace'],
    ['fast-crc32c', 'unsupported'],
    [child, 'replace'],
    ['sharp', 'unsupported'],
  ]);
});

test('Vite globs preserve exclusions and ignore unrelated overrides with colliding names', async (t) => {
  const root = await devProject(t);
  const dir = join(root, 'node_modules/driver');
  await mkdir(dir, { recursive: true });
  await writeFile(
    join(dir, 'package.json'),
    JSON.stringify({
      name: 'driver',
      exports: {
        '.': './driver.mjs',
        './api/_index.js': './driver.mjs',
        './api/other.js': './driver.mjs',
        './both_/index.js': './driver.mjs',
        './both/_index.js': './driver.mjs',
        './shared_/index.js': './driver.mjs',
        './shared/_index.js': './driver.mjs',
        './helpers/*.js': { workerd: './tools/*.mjs' },
      },
    }),
  );
  await writeFile(join(dir, 'driver.mjs'), "export default 'driver'");
  await mkdir(join(dir, 'tools'));
  await writeFile(join(dir, 'tools/active.mjs'), "export default 'active'");
  const crc = 'fast-crc32c/impls/js_crc32c.js';
  const include = ['fast-crc32c/impls/js*.js', 'driver/**/*.js'];
  const { found, optimized } = await explicitDeps(root, include, {
    exclude: ['fast-crc32c', crc, 'driver/both/_index.js'],
    overrides: {
      'fast-crc32c/impls/js/.crc32c.js': './adapter.mjs', // outside the glob
      'driver/api_/index.js': './adapter.mjs', // absent from exports
      'driver/both_/index.js': './adapter.mjs', // shares a chunk with an excluded import
      'driver/shared_/index.js': './adapter.mjs', // shares a chunk with an unconfigured import
      'driver/api/other.js': './adapter.mjs',
      'driver/helpers/active.js': './adapter.mjs',
    },
  });
  const replaced = ['driver/api/other.js', 'driver/helpers/active.js'];
  assert.deepEqual(
    found,
    replaced.map((id) => [id, 'replace']),
  );
  async function value(id) {
    return (await import(pathToFileURL(optimized[id].file))).default;
  }
  for (const id of replaced) assert.equal(await value(id), 'test-adapter');
  for (const id of ['driver/api/_index.js', 'driver/both/_index.js', 'driver/shared/_index.js'])
    assert.equal(await value(id), 'driver');
  assert.equal((await value(crc)).calculate('123456789'), 0xe3069283);
});

test('Vite treats nested includes and matching glob subpaths as distinct imports', async (t) => {
  const root = await devProject(t);
  for (const name of ['consumer', 'driver']) {
    const dir = join(root, 'node_modules', name);
    await mkdir(dir, { recursive: true });
    const exports = { '.': './index.mjs', './n/driver': './index.mjs' };
    await writeFile(join(dir, 'package.json'), JSON.stringify({ name, exports }));
    await writeFile(join(dir, 'index.mjs'), "export default 'original'");
  }
  // Vite gives both inputs the filename consumer_n_driver.js.
  const id = 'consumer/n/driver';
  const { found, optimized } = await explicitDeps(root, ['consumer > driver', 'consumer/n/*'], {
    exclude: [id],
    overrides: { driver: './adapter.mjs' },
  });
  assert.deepEqual(found, []);
  assert.equal((await import(pathToFileURL(optimized[id].file))).default, 'original');
});

test('Vite dev refreshes a local override for a transitive require on restart', async (t) => {
  const root = await devProject(t);
  const dir = join(root, 'node_modules/consumer');
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, 'package.json'), '{"name":"consumer","main":"index.cjs"}');
  await writeFile(join(dir, 'index.cjs'), "module.exports = require('fast-crc32c')");
  await writeFile(
    join(root, 'worker.js'),
    `import value from 'consumer'
     export default {fetch() { return Response.json(value) }}`,
  );
  for (const value of ['first', 'second']) {
    await writeFile(join(root, 'local.cjs'), 'module.exports = ' + JSON.stringify(value));
    assert.equal(await devRequest(root, { overrides: { 'fast-crc32c': './local.cjs' } }), value);
  }
});

test('Vite dev limits optimization to selected Worker servers and keys the cache by config', async () => {
  const worker = { consumer: 'server', resolve: { conditions: ['workerd'] } };
  async function optimizers(options = {}) {
    const config = await resolveConfig(
      {
        configFile: false,
        environments: {
          selected: worker,
          other: worker,
          client: { resolve: { conditions: ['workerd'] } },
        },
        plugins: [phinbel.vite({ environments: ['client', 'ssr', 'selected'], ...options })],
      },
      'serve',
    );
    return Object.fromEntries(
      Object.entries(config.environments).map(([name, env]) => [name, env.optimizeDeps]),
    );
  }
  const plugins = (env) =>
    env.rolldownOptions?.plugins
      ?.flat()
      .filter(Boolean)
      .map((p) => p.name) ?? [];
  const initial = await optimizers();
  assert.deepEqual(plugins(initial.client), []);
  assert.deepEqual(plugins(initial.ssr), []);
  assert.deepEqual(plugins(initial.other), []);
  assert.ok(plugins(initial.selected).includes('phinbel'));
  const excluded = await optimizers({ exclude: ['crc-native'] });
  assert.notDeepEqual(plugins(excluded.selected), plugins(initial.selected));

  const overrides = { legacy: './local.cjs' };
  const local = await optimizers({ overrides });
  assert.equal(local.selected.force, true);
  for (const env of ['client', 'ssr', 'other']) assert.equal(local[env].force, initial[env].force);
  for (const options of [
    { overrides, exclude: ['legacy'] },
    { overrides, mode: 'audit' },
    { overrides: { legacy: 'other-package' } },
  ]) {
    assert.equal((await optimizers(options)).selected.force, initial.selected.force);
  }
});

test('Cloudflare Vite and CLI bundles run transitive JS fallbacks in workerd', async (t) => {
  const root = await mkdtemp(join(import.meta.dirname, 'worker-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dir = join(root, 'node_modules', 'consumer');
  await mkdir(dir, { recursive: true });
  await writeFile(
    join(dir, 'package.json'),
    JSON.stringify({ name: 'consumer', main: 'compute.cjs' }),
  );
  await writeFile(
    join(dir, 'compute.cjs'),
    `
    const {calculate} = require('fast-crc32c')
    const {calculate: update} = require('@chainsafe/fast-crc32c')
    const {crc32} = require('crc-universal')
    const keccak = require('keccak')
    const {mask, unmask} = require('bufferutil')
    const valid = require('utf-8-validate')
    module.exports = () => {
      const bytes = Buffer.from('123456789')
      const buf = Buffer.alloc(9)
      const key = Buffer.from([1,2,3,4])
      mask(bytes, key, buf, 0, bytes.length)
      const masked = buf.toString('hex')
      unmask(buf, key)
      return {
        crc32c: calculate(buf).toString(16),
        incremental: update(buf.subarray(4), update(buf.subarray(0,4))).toString(16),
        crc32: crc32(buf).toString(16),
        digest: keccak('keccak256').update('Hello ').update('world!').digest('hex'),
        masked,
        utf8: [valid(Buffer.from('☕')), valid(Buffer.from([0xc0,0x80]))]
      }
    }
  `,
  );
  await writeFile(
    join(root, 'worker.js'),
    `
    import compute from 'consumer'
    export default { fetch() {
      try { return Response.json(compute()) }
      catch (error) { return new Response(error.message, { status: 500 }) }
    } }
  `,
  );
  const expected = {
    status: 200,
    body: JSON.stringify({
      crc32c: 'e3069283',
      incremental: 'e3069283',
      crc32: 'cbf43926',
      digest: 'ecd0e108a98e192af1d2c25055f4e3bed784b5c877204e73219a5203251feaab',
      masked: '303030303434343c38',
      utf8: [true, false],
    }),
  };
  const cli = join(import.meta.dirname, '../dist/cli.js');
  // Exercise a CommonJS dependency of the CLI input using a Workers-only builtin.
  const cliEntry = join(root, 'cli-entry.js');
  await writeFile(
    join(dir, 'runtime.cjs'),
    `const {WorkerEntrypoint} = require('cloudflare:workers')
    if (typeof WorkerEntrypoint !== 'function') throw new Error('Missing WorkerEntrypoint')`,
  );
  await writeFile(
    cliEntry,
    "import './node_modules/consumer/runtime.cjs'; export {default} from './worker.js'",
  );
  async function buildCli(mode) {
    await writeFile(join(root, 'phinbel.json'), JSON.stringify({ mode }));
    await promisify(execFile)(
      process.execPath,
      [cli, 'build', 'cli-entry.js', '-o', 'bundle.mjs'],
      {
        cwd: root,
      },
    );
    return readFile(join(root, 'bundle.mjs'), 'utf8');
  }
  const baseline = await request(await buildCli('audit'));
  assert.equal(baseline.status, 500);
  assert.match(baseline.body, /no CRC-32C implementation/);
  assert.deepEqual(await request(await buildCli('strict')), expected);

  await writeFile(
    join(root, 'cloudflare.config.ts'),
    'export default ' +
      JSON.stringify({
        worker: { ...config, entrypoint: 'worker.js' },
      }),
  );
  const found = [];
  const builder = await createBuilder({
    root,
    configFile: false,
    logLevel: 'error',
    plugins: [
      phinbel.vite({ environments: ['example'], onFinding: (row) => found.push(row.source) }),
      cloudflare({ types: { generate: false }, viteEnvironment: { name: 'example' } }),
    ],
  });
  await builder.buildApp();
  assert.deepEqual([...new Set(found)].sort(), [
    '@chainsafe/fast-crc32c',
    'bufferutil',
    'crc-universal',
    'fast-crc32c',
    'keccak',
    'utf-8-validate',
  ]);
  const bundle = await readFile(
    join(root, '.cloudflare/output/v1/workers/default/bundle/index.js'),
    'utf8',
  );
  assert.deepEqual(await request(bundle), expected);
});

test('JS fallbacks for Node entries run on typed arrays without nodejs_compat', async (t) => {
  const root = await mkdtemp(join(import.meta.dirname, 'worker-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(
    join(root, 'consumer.cjs'),
    `
    const {mask, unmask} = require('@audc/bufferutil')
    const {crc32} = require('crc-universal')
    const checksum = require('crc32-universal')
    const compatible = require('crc-native')
    const {crc32c} = require('@node-rs/crc32')
    const {toBufferLE} = require('@vekexasia/bigint-buffer2')
    module.exports = () => {
      // Both CRC-32 loaders normally delegate this size to a native addon.
      const bytes = Uint8Array.from({length: 300}, (_, i) => i)
      const key = toBufferLE(0x04030201n, 4)
      const out = new Uint8Array(bytes.length + 1)
      mask(bytes, key, out, 1, bytes.length)
      const prefix = Array.from(out.subarray(0, 5))
      const restored = out.subarray(1)
      unmask(restored, key)
      return {
        prefix, crc: crc32(restored).toString(16), checksum: checksum(restored).toString(16),
        direct: compatible.crc32(restored).toString(16), seeded: crc32c('56789', crc32c('1234')).toString(16)
      }
    }
  `,
  );
  const found = [];
  const result = await build({
    stdin: {
      resolveDir: root,
      contents: `
        import {toBigIntBESigned} from '@vekexasia/bigint-buffer2'
        import compute from './consumer.cjs'
        export default { fetch() {
          const signed = toBigIntBESigned(Uint8Array.of(0xff, 0xfe)).toString()
          return Response.json({...compute(), signed})
        } }
      `,
    },
    // Exercise the native loaders even for packages with browser mappings.
    platform: 'neutral',
    mainFields: ['main'],
    conditions: ['workerd', 'node'],
    bundle: true,
    format: 'esm',
    write: false,
    plugins: [
      phinbel.esbuild({
        mode: 'strict',
        nodeCompat: false,
        onFinding: ({ source, replacement }) => found.push([source, basename(replacement)]),
      }),
    ],
  });
  assert.deepEqual(found.sort(), [
    ['@audc/bufferutil', 'fallback.js'],
    ['@node-rs/crc32', 'crc.cjs'],
    ['@vekexasia/bigint-buffer2', 'bigint2.cjs'],
    ['@vekexasia/bigint-buffer2', 'bigint2.js'],
    ['crc-native', 'fallback.js'],
    ['crc-universal', 'fallback.js'],
    ['crc32-universal', 'crc32.js'],
  ]);
  assert.deepEqual(await request(result.outputFiles[0].text, []), {
    status: 200,
    body: JSON.stringify({
      prefix: [0, 1, 3, 1, 7],
      crc: '3abcfcee',
      checksum: '3abcfcee',
      direct: '3abcfcee',
      seeded: 'e3069283',
      signed: '-2',
    }),
  });
});

test('CLI bundles compatible packages and adapters with no configuration or add step', async (t) => {
  const root = await mkdtemp(join(import.meta.dirname, 'worker-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dir = join(root, 'node_modules', 'consumer');
  const legacy = join(dir, 'node_modules', 'utf-8-validate');
  await mkdir(legacy, { recursive: true });
  await writeFile(
    join(dir, 'package.json'),
    JSON.stringify({ name: 'consumer', type: 'commonjs' }),
  );
  await writeFile(
    join(legacy, 'package.json'),
    JSON.stringify({ name: 'utf-8-validate', version: '1.2.2' }),
  );
  await writeFile(join(legacy, 'index.js'), "throw new Error('native validation')");
  await writeFile(join(legacy, 'fallback.js'), 'exports.Validation = {isValidUTF8: () => true}');
  const ids = join(dir, 'node_modules', 'nanoid');
  await mkdir(ids);
  await writeFile(
    join(ids, 'package.json'),
    JSON.stringify({
      name: 'nanoid',
      version: '2.1.11',
      browser: { './index.js': './index.browser.js' },
    }),
  );
  await writeFile(join(ids, 'index.js'), "throw new Error('Node ID generator')");
  await writeFile(join(ids, 'index.browser.js'), "throw new Error('legacy browser generator')");
  await writeFile(
    join(dir, 'index.js'),
    `
    const {Readable} = require('node:stream')
    const {once} = require('node:events')
    const {Validation} = require('utf-8-validate')
    const id = require('nanoid')
    const {fromStream, calculate} = require('sse4_crc32')
    const {crc32} = require('crc-native')
    const {crc32c} = require('@node-rs/crc32')
    const {calculate: fork} = require('@owncoral/fast-crc32c')
    const {toBufferLE, toBigIntLE} = require('@trufflesuite/bigint-buffer')
    module.exports = async () => {
      const bytes = Buffer.from('123456789')
      const sink = fromStream(Readable.from(['456', '789']), calculate('123'))
      await once(sink, 'finish')
      return {
        stream: sink.crc,
        id: id(12).length,
        legacy: [Validation.isValidUTF8(bytes), Validation.isValidUTF8(Buffer.from([0xc0,0x80]))],
        crc: crc32(bytes),
        chunked: crc32c(bytes.subarray(4), crc32c('1234')),
        fork: fork(bytes),
        bigint: toBigIntLE(toBufferLE(0x123456789abcdefn, 8)).toString(16)
      }
    }
  `,
  );
  await writeFile(
    join(root, 'worker.js'),
    `
    import compute from 'consumer'
    import valid from 'utf-8-validate'
    import { nanoid } from 'nanoid'
    import {crc32} from '@node-rs/crc32'
    export default {async fetch() {
      return Response.json({...await compute(), current: valid(Buffer.of(0xff)), unicode: crc32('☕'), currentId: nanoid().length})
    }}
  `,
  );
  const cli = join(import.meta.dirname, '../dist/cli.js');
  const { stdout } = await promisify(execFile)(
    process.execPath,
    [cli, 'build', 'worker.js', '-o', 'bundle.mjs', '--json'],
    { cwd: root },
  );
  const { findings } = JSON.parse(stdout);
  const versions = findings
    .filter((row) => row.source === 'utf-8-validate')
    .map((row) => row.version);
  assert.deepEqual(versions.sort(), ['1.2.2', '6.2.0']);
  assert.ok(
    findings.some(
      (row) =>
        row.source === 'nanoid' &&
        row.version === '2.1.11' &&
        row.resolved.endsWith('index.browser.js'),
    ),
  );
  assert.ok(
    findings.some(
      (row) => row.source === '@node-rs/crc32' && row.replacement.endsWith('crc-browser.js'),
    ),
  );
  const bundle = await readFile(join(root, 'bundle.mjs'), 'utf8');
  assert.doesNotMatch(bundle, /native validation|crc32-wasm32-wasi|node-gyp-build/);
  assert.deepEqual(await request(bundle), {
    status: 200,
    body: JSON.stringify({
      stream: 0xe3069283,
      id: 12,
      legacy: [true, false],
      crc: 0xcbf43926,
      chunked: 0xe3069283,
      fork: 0xe3069283,
      bigint: '123456789abcdef',
      current: false,
      unicode: 1826273797,
      currentId: 21,
    }),
  });
});

test('ID generators and SDK helpers run without Node built-ins or Phinbel options', async (t) => {
  const root = await mkdtemp(join(import.meta.dirname, 'worker-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(
    join(root, 'consumer.cjs'),
    `
    const {fromBase64, toBase64} = require('@aws-sdk/util-base64-node')
    const {toUtf8, fromUtf8} = require('@aws-sdk/util-utf8-node')
    const {toUint8Array} = require('@aws-sdk/util-utf8')
    const smithy = require('@smithy/util-base64')
    module.exports = input => {
      const bytes = fromUtf8(input)
      const view = toUint8Array(new DataView(bytes.buffer, 3, 3))
      let bad = false
      try { fromBase64('YQ') } catch (error) { bad = error instanceof TypeError }
      return [toUtf8(fromBase64(toBase64(bytes))), toBase64(view), smithy.toBase64('☕'), bad]
    }
  `,
  );
  const options = {
    stdin: {
      resolveDir: root,
      contents: `
        import {v4, v5, validate} from 'uuid'
        import {nanoid, customAlphabet} from 'nanoid'
        import getRandomValues from 'get-random-values'
        import { random } from '@lukeed/csprng'
        import {toUtf8} from '@smithy/util-utf8'
        import {fromBase64} from '@aws-sdk/util-base64'
        import compute from './consumer.cjs'
        export default {fetch() {
          const bytes = random(16)
          return Response.json([
            ...compute('\\ufeff☕test'), toUtf8(fromBase64('4piV')), toUtf8('☕'),
            validate(v4()), v5('cloudflare.com', v5.DNS), nanoid(17).length,
            /^[abc]{8}$/.test(customAlphabet('abc', 8)()),
            bytes.byteLength, getRandomValues(bytes) === bytes
          ])
        }}
      `,
    },
    platform: 'neutral',
    mainFields: ['module', 'main'],
    conditions: ['workerd', 'node'],
    bundle: true,
    format: 'esm',
    write: false,
    logLevel: 'silent',
  };
  await assert.rejects(build(options), /Could not resolve "(?:node:)?(?:buffer|crypto)"/);
  const result = await build({ ...options, plugins: [phinbel.esbuild()] });
  const bundle = result.outputFiles[0].text;
  assert.doesNotMatch(bundle, /node:crypto|node:buffer|util-buffer-from/);
  assert.deepEqual(await request(bundle, []), {
    status: 200,
    body: JSON.stringify([
      '\ufeff☕test',
      '4piV',
      '4piV',
      true,
      '☕',
      '☕',
      true,
      '9c48b9a3-111b-562f-9a58-f48abcaef99e',
      17,
      true,
      16,
      true,
    ]),
  });
});

test('a fully specified legacy uuid.v1 can run at Worker startup', async (t) => {
  const root = await mkdtemp(join(import.meta.dirname, 'worker-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const pkg = join(root, 'node_modules', 'uuid');
  await mkdir(pkg, { recursive: true });
  await writeFile(join(pkg, 'package.json'), JSON.stringify({ name: 'uuid', version: '3.4.0' }));
  await writeFile(join(pkg, 'index.js'), "throw new Error('unexpected Node entry')");
  const result = await build({
    stdin: {
      resolveDir: root,
      contents: `
        import uuid from 'uuid'
        const id = uuid.v1({node:[0,1,2,3,4,5], clockseq:0x1234, msecs:12345, nsecs:567})
        export default {fetch() {
          return Response.json([id, uuid.v1()[14], uuid()[14]])
        }}
      `,
    },
    bundle: true,
    format: 'esm',
    write: false,
    plugins: [phinbel.esbuild()],
  });
  assert.deepEqual(await request(result.outputFiles[0].text, []), {
    status: 200,
    body: JSON.stringify(['1adcf4c7-1dd2-11b2-9234-000102030405', '1', '4']),
  });
});

test('Node entries retain Buffer methods in Workers with and without nodejs_compat', async () => {
  const result = await build({
    stdin: {
      resolveDir: import.meta.dirname,
      contents: `
        import {random} from '@lukeed/csprng'
        const {random: commonjs} = require('@lukeed/csprng')
        const {toBufferBE} = require('@trufflesuite/bigint-buffer')
        import {toUint8Array} from '@smithy/util-utf8'
        export default {fetch() {
          const samples = [random, commonjs].map(generate => {
            const bytes = generate(16)
            return {
              length: bytes.byteLength,
              hex: /^[0-9a-f]{32}$/.test(bytes.toString('hex')),
              native: globalThis.Buffer?.isBuffer(bytes) ?? null,
            }
          })
          const id = toBufferBE(0x1234n, 3)
          const converted = toUint8Array(id)
          return Response.json({
            samples, large: commonjs(65537).length,
            same: converted === id, hex: converted.toString('hex'),
            native: globalThis.Buffer?.isBuffer(converted) ?? null,
          })
        }}
      `,
    },
    platform: 'neutral',
    conditions: ['workerd', 'node'],
    mainFields: ['main'],
    bundle: true,
    format: 'esm',
    write: false,
    plugins: [phinbel.esbuild()],
  });
  for (const native of [true, null]) {
    const sample = { length: 16, hex: true, native };
    assert.deepEqual(await request(result.outputFiles[0].text, native ? undefined : []), {
      status: 200,
      body: JSON.stringify({
        samples: [sample, sample],
        large: 65537,
        same: true,
        hex: '001234',
        native,
      }),
    });
  }
});

test('SDK UTF-8 adapters match the host decoder for BOM-prefixed JSON', async () => {
  const options = {
    stdin: {
      resolveDir: import.meta.dirname,
      contents: `
        import {toUtf8 as aws} from '@aws-sdk/util-utf8'
        import {toUtf8 as smithy} from '@smithy/util-utf8'
        const {toUtf8: commonjs} = require('@smithy/util-utf8')
        export default {fetch() {
          const bytes = Uint8Array.of(0xef, 0xbb, 0xbf, 123, 125)
          return Response.json([aws(bytes), smithy(bytes), commonjs(bytes)])
        }}
      `,
    },
    bundle: true,
    write: false,
    format: 'esm',
    conditions: ['workerd'],
    mainFields: ['module', 'main'],
  };
  for (const [platform, plugins, expected] of [
    ['browser', [], '{}'],
    ['browser', [phinbel.esbuild()], '{}'],
    ['neutral', [phinbel.esbuild()], '\ufeff{}'],
  ]) {
    const result = await build({ ...options, platform, plugins });
    assert.deepEqual(await request(result.outputFiles[0].text, []), {
      status: 200,
      body: JSON.stringify([expected, expected, expected]),
    });
  }
});

test('Cloudflare Vite handles SSH, XZ and QStash with phinbel() and no package settings', async (t) => {
  const root = await mkdtemp(join(import.meta.dirname, 'worker-vite-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(
    join(root, 'cloudflare.config.ts'),
    'export default ' +
      JSON.stringify({
        worker: { ...config, entrypoint: 'worker.js' },
      }),
  );
  await writeFile(
    join(root, 'worker.js'),
    `
    import ssh from '../ssh-worker.mjs'
    import {xzAsync, unxzAsync} from 'node-liblzma'
    import {Client} from '@upstash/qstash'
    export default {async fetch(){
      const client = new Client({token:'fixture'})
      const data = await unxzAsync(await xzAsync('abc'))
      const response = await ssh.fetch()
      const [version, path, connected] = await response.json()
      return Response.json([version, path, connected, new TextDecoder().decode(data), typeof client.publishJSON])
    }}
  `,
  );
  const builder = await createBuilder({
    root,
    configFile: false,
    logLevel: 'error',
    plugins: [phinbel.vite(), cloudflare({ types: { generate: false } })],
  });
  await builder.buildApp();
  const bundle = await readFile(
    join(root, '.cloudflare/output/v1/workers/default/bundle/index.js'),
    'utf8',
  );
  assert.doesNotMatch(
    bundle,
    /sshcrypto\.node|cpufeatures\.node|WebAssembly\.instantiate|\bimport\s*\(/,
  );
  assert.deepEqual(await request(bundle), {
    status: 200,
    body: JSON.stringify(['13.0.1', '/fixture/sample.txt', true, 'abc', 'function']),
  });
});
