import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { extname, join } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

import upwind, { createAdapter } from '@stayingupwind/adapter';
import phinbel, { phinbel as namedPlugin, withPhinbel } from 'phinbel/upwind';
import bridge from 'phinbel/upwind/adapter';

const require = createRequire(import.meta.url);
const context = {
  phase: 'phase-production-build',
  projectDir: process.cwd(),
  nextVersion: '16.5.3',
};
const glob = '**/node_modules/fast-crc32c/loader.js';

test('the plugin and adapter bridge preserve Upwind hooks and identity', () => {
  assert.equal(phinbel, namedPlugin);
  for (const adapter of [phinbel()(upwind), withPhinbel(upwind), bridge]) {
    assert.equal(adapter.name, upwind.name);
    assert.equal(adapter.onBuildComplete, upwind.onBuildComplete);
    assert.equal(adapter.getCapabilities, upwind.getCapabilities);
    assert.notEqual(adapter.modifyConfig, upwind.modifyConfig);
  }
});

test('the standalone plugin can decorate a host without importing Upwind', async () => {
  await promisify(execFile)(process.execPath, [
    '--input-type=module',
    '--eval',
    `
      import { registerHooks } from 'node:module'
      registerHooks({
        resolve(name, context, next) {
          if (name === '@stayingupwind/adapter') throw new Error('Unexpected Upwind dependency')
          return next(name, context)
        }
      })
      const { default: phinbel } = await import('phinbel/upwind')
      phinbel()({ name: 'host' })
    `,
  ]);
});

test('the plugin loads app configuration and passes only Next.js options to Turbopack', async (t) => {
  t.mock.property(process, 'env', { ...process.env, TURBOPACK: '1' });
  const projectDir = await mkdtemp(join(process.cwd(), 'upwind-fixture-'));
  t.after(() => rm(projectDir, { recursive: true, force: true }));
  await writeFile(
    join(projectDir, 'phinbel.config.ts'),
    `
      const overrides: Record<string, string> = { redis: './worker.mjs' }
      export default {
        overrides, mode: 'audit', nodeCompat: false, environments: ['ssr'], onFinding() {}
      }
    `,
  );
  const root = join(projectDir, 'compat');
  const adapter = phinbel({ root, mode: 'strict' })({ name: 'host' });
  const config = await adapter.modifyConfig({}, { ...context, projectDir });
  const [entry] = config.turbopack.rules[turboGlob('redis')].loaders;
  assert.deepEqual(JSON.parse(entry.options.phinbel), {
    root,
    mode: 'strict',
    nodeCompat: false,
    overrides: { redis: './worker.mjs' },
  });
});

test('Next 16.2 uses the active workspace app directory unless root is explicit', async (t) => {
  t.mock.property(process, 'env', { ...process.env, TURBOPACK: '1' });
  const { NextBuildContext } = require('next/dist/build/build-context.js');
  const saved = Object.getOwnPropertyDescriptor(NextBuildContext, 'dir');
  t.after(() => {
    if (saved) Object.defineProperty(NextBuildContext, 'dir', saved);
    else delete NextBuildContext.dir;
  });
  const app = join(process.cwd(), 'apps/web');
  NextBuildContext.dir = app;
  const legacy = { phase: context.phase, nextVersion: '16.2.0' };
  async function configuredRoot(ctx, root) {
    const adapter = withPhinbel({ name: 'host' }, { root });
    const config = await adapter.modifyConfig({}, ctx);
    const [entry] = config.turbopack.rules[glob].loaders;
    return JSON.parse(entry.options.phinbel).root;
  }
  assert.equal(await configuredRoot(legacy), app);
  assert.equal(await configuredRoot(context), context.projectDir);
  const explicit = join(process.cwd(), 'packages/compat');
  assert.equal(await configuredRoot(legacy, explicit), explicit);
  assert.equal(await configuredRoot(context, explicit), explicit);
});

test('Turbopack checks the resolved package entry only on production server builds', async (t) => {
  t.mock.property(process, 'env', { ...process.env, TURBOPACK: '1' });
  const base = {
    name: 'host',
    async modifyConfig() {
      return { turbopack: { rules: { '*.svg': { loaders: ['svg-loader'] } } } };
    },
  };
  const config = await withPhinbel(base).modifyConfig({}, context);
  const rules = config.turbopack.rules;
  assert.deepEqual(rules['*.svg'], { loaders: ['svg-loader'] });
  assert.deepEqual(rules[glob].condition, { all: ['production', { not: 'browser' }] });
  const [entry] = rules[glob].loaders;
  const loader = require(entry.loader);
  const call = (resourcePath, opts = entry.options) =>
    loader.call({ resourcePath, getOptions: () => opts }, 'original');
  const resolved = require.resolve('fast-crc32c');
  assert.match(call(resolved), /require\("\.\/impls\/js_crc32c\.js"\)/);
  assert.equal(call(resolved, { phinbel: '{"exclude":["fast-crc32c"]}' }), 'original');
  assert.equal(call(resolved, { phinbel: '{"mode":"audit"}' }), 'original');
  assert.equal(call(require.resolve('fast-crc32c/impls/js_crc32c.js')), 'original');
});

test('Turbopack checks runtime requirements on browser-selected entries in Edge builds', async (t) => {
  t.mock.property(process, 'env', { ...process.env, TURBOPACK: '1' });
  const mapped = '**/node_modules/keccak/js.js';
  const options = { mode: 'strict', nodeCompat: false };
  async function rulesFor(extra = {}) {
    const adapter = withPhinbel({ name: 'host' }, { ...options, ...extra });
    const config = await adapter.modifyConfig({}, context);
    return config.turbopack.rules;
  }
  const rules = await rulesFor();
  assert.deepEqual(rules[mapped].condition, { all: ['production', { not: 'browser' }] });
  const [entry] = rules[mapped].loaders;
  const loader = require(entry.loader);
  const resourcePath = require.resolve('keccak/js.js');
  const source = await readFile(resourcePath, 'utf8');
  const load = (options) => loader.call({ resourcePath, getOptions: () => options }, source);
  assert.throws(() => load(entry.options), /keccak.*global Buffer/);
  assert.equal(load({ phinbel: '{}' }), source);
  assert.equal((await rulesFor({ exclude: ['keccak'] }))[mapped], undefined);
  const overridden = await rulesFor({ overrides: { keccak: './replacement.cjs' } });
  assert.equal(overridden[mapped], undefined);
  assert.ok(overridden[turboGlob('keccak')]);
});

test('Turbopack skips excluded subpaths before validating active overrides', async (t) => {
  t.mock.property(process, 'env', { ...process.env, TURBOPACK: '1' });
  const overrides = { '@scope/lib/sub': './adapter.cjs' };
  const host = { name: 'host' };
  const config = await withPhinbel(host, { overrides, exclude: ['@scope/lib/sub'] }).modifyConfig(
    {},
    context,
  );
  assert.ok(!config.transpilePackages.includes('@scope/lib'));
  assert.ok(!Object.keys(config.turbopack.rules).some((glob) => glob.includes('@scope/lib')));
  await assert.rejects(withPhinbel(host, { overrides }).modifyConfig({}, context), /package root/);
});

const esmOverrides = {
  'server-dep': './server.cjs',
  'named-dep': './named.mjs',
  'typed-cjs': './invoke.cjs',
  redis: './worker.mjs',
};
const turboGlob = (source) => `**/node_modules/${source}/**/*.{js,cjs,mjs,jsx,ts,cts,mts,tsx}`;

async function esmFixture(root) {
  const typed = join(root, 'node_modules/redis');
  await mkdir(join(typed, 'src'), { recursive: true });
  await writeFile(
    join(typed, 'package.json'),
    JSON.stringify({
      name: 'redis',
      type: 'module',
      exports: { '.': './src/index.ts', './helper': './src/helper.ts' },
    }),
  );
  await writeFile(
    join(typed, 'src/index.ts'),
    `
    export type Client = string
    export type { Options } from './helper'
    export interface Backend { client: Client }
    export const client: Client = 'missed'
  `,
  );
  await writeFile(
    join(typed, 'src/helper.ts'),
    "export type Options = {}; export const helper: string = 'helper'",
  );
  await writeFile(join(root, 'worker.mjs'), "export const client = 'worker'");
  const server = join(root, 'node_modules/server-dep');
  const named = join(root, 'node_modules/named-dep');
  await mkdir(server, { recursive: true });
  await mkdir(named, { recursive: true });
  await writeFile(
    join(server, 'package.json'),
    JSON.stringify({
      name: 'server-dep',
      exports: {
        '.': { 'react-server': './server.mjs', default: './index.mjs' },
        './extra': './extra.mjs',
      },
    }),
  );
  await writeFile(join(server, 'server.mjs'), "const v = 'missed'; export { v as default }");
  await writeFile(join(server, 'index.mjs'), "export default 'missed'");
  await writeFile(join(server, 'extra.mjs'), "export default 'extra'");
  await writeFile(join(root, 'server.cjs'), "module.exports = 'server'");
  await writeFile(
    join(named, 'package.json'),
    JSON.stringify({
      name: 'named-dep',
      type: 'module',
      browser: 'browser.js',
      module: 'index.js',
      main: 'main.cjs',
    }),
  );
  await writeFile(join(named, 'browser.js'), "export const value = 'browser'");
  await writeFile(join(named, 'main.cjs'), "exports.value = 'main'");
  await writeFile(join(named, 'index.js'), 'export function value() { return <div>missed</div> }');
  await writeFile(
    join(named, 'child.js'),
    "export const child = 'child'; export function View() { return <div>child</div> }",
  );
  const cjs = join(root, 'node_modules/typed-cjs');
  await mkdir(cjs, { recursive: true });
  await writeFile(
    join(cjs, 'package.json'),
    JSON.stringify({ name: 'typed-cjs', main: 'index.ts' }),
  );
  await writeFile(join(cjs, 'index.ts'), "module.exports = (): string => 'missed'");
  await writeFile(join(root, 'invoke.cjs'), "module.exports = () => 'invoked'");
  await writeFile(join(root, 'named.mjs'), "export const value = 'named'");
}

test('Turbopack emits a relative override under a workspace path containing #', async (t) => {
  t.mock.property(process, 'env', { ...process.env, TURBOPACK: '1' });
  const root = await mkdtemp(join(process.cwd(), 'upwind-fixture-ticket#42-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await esmFixture(root);
  const config = await withPhinbel(
    { name: 'host' },
    { overrides: { 'named-dep': './named.mjs' } },
  ).modifyConfig({}, { ...context, projectDir: root });
  const [entry] = config.turbopack.rules[turboGlob('named-dep')].loaders;
  const resourcePath = join(root, 'node_modules/named-dep/index.js');
  const output = require(entry.loader).call(
    { resourcePath, getOptions: () => entry.options },
    await readFile(resourcePath, 'utf8'),
  );
  assert.doesNotMatch(output, /\\u0000|\0/);
  assert.match(output, /\.\.\/\.\.\/named\.mjs/);
  await writeFile(resourcePath, output);
  assert.equal((await import(pathToFileURL(resourcePath).href)).value, 'named');
});

test('Turbopack forwards default and named-only ES module exports without touching subpaths', async (t) => {
  t.mock.property(process, 'env', { ...process.env, TURBOPACK: '1' });
  const root = await mkdtemp(join(process.cwd(), 'upwind-fixture-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await esmFixture(root);
  const config = await withPhinbel(
    { name: 'host' },
    { root, overrides: esmOverrides },
  ).modifyConfig({}, context);
  for (const [source, file, expected] of [
    ['server-dep', 'server.mjs', { default: 'server' }],
    ['server-dep', 'index.mjs', { default: 'server' }],
    ['server-dep', 'extra.mjs', { default: 'extra' }],
    ['named-dep', 'index.js', { value: 'named' }],
  ]) {
    const glob = turboGlob(source);
    const [entry] = config.turbopack.rules[glob].loaders;
    const resourcePath = join(root, 'node_modules', source, file);
    const forwarder = require(entry.loader).call(
      { resourcePath, getOptions: () => entry.options },
      await readFile(resourcePath, 'utf8'),
    );
    await writeFile(resourcePath, forwarder);
    assert.deepEqual({ ...(await import(pathToFileURL(resourcePath).href)) }, expected);
  }
});

for (const [source, manifest, entry, contents] of [
  [
    'legacy-client',
    { name: 'redis', type: 'module', main: './src/index.js' },
    'index.js',
    "export default 'original'",
  ],
  [
    'edge-dep',
    {
      name: 'edge-dep',
      exports: { 'edge-light': './src/edge.mjs', default: './src/index.mjs' },
    },
    'edge.mjs',
    "export default 'edge'",
  ],
  [
    'unnamed-ui',
    { main: './src/index' },
    'index.tsx',
    'export default function View() { return <div>original</div> }',
  ],
]) {
  test(`Turbopack overrides the installed ${source} root and preserves its subpaths`, async (t) => {
    t.mock.property(process, 'env', { ...process.env, TURBOPACK: '1' });
    const root = await mkdtemp(join(process.cwd(), 'upwind-fixture-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const pkg = join(root, 'node_modules', source);
    const dir = join(pkg, 'src');
    await mkdir(dir, { recursive: true });
    await writeFile(join(pkg, 'package.json'), JSON.stringify(manifest));
    await writeFile(join(dir, entry), contents);
    if (manifest.exports)
      await writeFile(join(pkg, manifest.exports.default), "export default 'node'");
    await writeFile(join(root, 'adapter.mjs'), "export default 'adapted'");
    const config = await withPhinbel(
      { name: 'host' },
      { root, overrides: { [source]: './adapter.mjs' } },
    ).modifyConfig({}, context);
    const [rule] = config.turbopack.rules[turboGlob(source)].loaders;
    function transform(file, input) {
      return require(rule.loader).call(
        { resourcePath: join(dir, file), getOptions: () => rule.options },
        input,
      );
    }
    const subpath = 'child' + extname(entry);
    await writeFile(join(dir, subpath), contents);
    assert.equal(transform(subpath, contents), contents);
    const forwarder = transform(entry, contents);
    assert.notEqual(forwarder, contents);
    const output = join(dir, 'forwarder.mjs');
    await writeFile(output, forwarder);
    assert.equal((await import(pathToFileURL(output).href)).default, 'adapted');
  });
}

test('Turbopack normalizes JSX roots, skips subpaths and preserves TS CommonJS calls', async (t) => {
  t.mock.property(process, 'env', { ...process.env, TURBOPACK: '1' });
  const root = await mkdtemp(join(process.cwd(), 'upwind-fixture-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await esmFixture(root);
  const config = await withPhinbel(
    { name: 'host' },
    { root, overrides: esmOverrides },
  ).modifyConfig({}, context);
  function transform(source, file, contents) {
    const [entry] = config.turbopack.rules[turboGlob(source)].loaders;
    const resourcePath = join(root, 'node_modules', source, file);
    return require(entry.loader).call({ resourcePath, getOptions: () => entry.options }, contents);
  }
  const jsx = await readFile(join(root, 'node_modules/named-dep/child.js'), 'utf8');
  assert.equal(transform('named-dep', 'child.js', jsx), jsx);
  // A subpath can contain syntax that a different project loader handles.
  assert.equal(transform('named-dep', 'child.js', '@unparsed'), '@unparsed');
  const dir = join(root, 'node_modules/typed-cjs');
  for (const [name, source] of [
    ['assignment', "module.exports = (): string => 'missed'"],
    ['export-equals', "const fn = (): string => 'missed'; export = fn"],
  ]) {
    const output = transform('typed-cjs', 'index.ts', source);
    const js = join(dir, name + '.cjs');
    await writeFile(js, output);
    assert.equal(require(js)(), 'invoked');
  }
});

test('Upwind driver defaults yield only to active overrides, never to explicit project externals', async (t) => {
  t.mock.property(process, 'env', { ...process.env, TURBOPACK: '1' });
  const root = await mkdtemp(join(process.cwd(), 'upwind-fixture-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const run = (options, external = ['project-dep']) =>
    withPhinbel(upwind, { overrides: { redis: './worker.mjs' }, ...options }).modifyConfig(
      {
        experimental: {},
        serverExternalPackages: external,
        transpilePackages: ['project-transpiled'],
      },
      { ...context, projectDir: root },
    );
  const config = await run({});
  assert.ok(config.transpilePackages.includes('redis'));
  assert.ok(config.transpilePackages.includes('project-transpiled'));
  assert.ok(!config.serverExternalPackages.includes('redis'));
  assert.ok(config.serverExternalPackages.includes('ioredis'));
  assert.ok(config.serverExternalPackages.includes('project-dep'));
  await assert.rejects(run({}, ['redis']), /Remove redis from serverExternalPackages/);
  for (const options of [{ mode: 'audit' }, { exclude: ['redis'] }]) {
    const unchanged = await run(options);
    assert.ok(unchanged.serverExternalPackages.includes('redis'));
    assert.ok(!unchanged.transpilePackages.includes('redis'));
  }
  const native = withPhinbel(createAdapter({ target: 'node' }), {
    overrides: { redis: './worker.mjs' },
  });
  const original = { experimental: {}, serverExternalPackages: ['redis'] };
  const node = await native.modifyConfig(original, { ...context, projectDir: root });
  assert.deepEqual(node.serverExternalPackages, ['redis']);
  assert.equal(node.transpilePackages, undefined);
});

test('Turbopack forwards only runtime exports of TypeScript roots and preserves subpaths', async (t) => {
  t.mock.property(process, 'env', { ...process.env, TURBOPACK: '1' });
  const root = await mkdtemp(join(process.cwd(), 'upwind-fixture-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await esmFixture(root);
  const config = await withPhinbel(
    { name: 'host' },
    { root, overrides: esmOverrides },
  ).modifyConfig({}, context);
  const [entry] = config.turbopack.rules[turboGlob('redis')].loaders;
  const dir = join(root, 'node_modules/redis/src');
  for (const file of ['index.ts', 'helper.ts']) {
    const resourcePath = join(dir, file);
    const contents = await readFile(resourcePath, 'utf8');
    const output = require(entry.loader).call(
      { resourcePath, getOptions: () => entry.options },
      contents,
    );
    if (file === 'helper.ts') {
      assert.equal(output, contents);
    } else {
      // Node.js disallows type stripping within node_modules. Execute the
      // generated JS in the same directory to exercise its relative import.
      const js = join(dir, 'output.mjs');
      await writeFile(js, output);
      assert.deepEqual({ ...(await import(pathToFileURL(js).href)) }, { client: 'worker' });
    }
  }
});

test('overrides undo default externalization and reject explicit conflicts', async (t) => {
  t.mock.property(process, 'env', { ...process.env, TURBOPACK: '1' });
  const custom = withPhinbel({ name: 'host' }, { overrides: { bcrypt: './fallback.cjs' } });
  const base = { experimental: {}, transpilePackages: ['consumer'] };
  const config = await custom.modifyConfig({ ...base }, context);
  assert.ok(config.transpilePackages.includes('consumer'));
  assert.ok(config.transpilePackages.includes('bcrypt'));
  await assert.rejects(
    custom.modifyConfig({ ...base, serverExternalPackages: ['bcrypt'] }, context),
    /Remove bcrypt from serverExternalPackages/,
  );
});

test('webpack preserves project plugins and adds Phinbel only to server compilations', async (t) => {
  t.mock.property(process, 'env', { ...process.env, TURBOPACK: '' });
  const first = {};
  const host = {
    name: 'host',
    modifyConfig: () => ({ webpack: () => ({ plugins: [first] }) }),
  };
  const config = await withPhinbel(host).modifyConfig({}, context);
  assert.deepEqual(config.webpack({}, { isServer: false }).plugins, [first]);
  assert.deepEqual(config.webpack({}, { isServer: true, dev: true }).plugins, [first]);
  const plugins = config.webpack({}, { isServer: true }).plugins;
  assert.equal(plugins.length, 2);
  assert.equal(plugins[0], first);
  assert.equal(typeof plugins[1].apply, 'function');
});

test('development and Upwind Node builds skip loading Phinbel configuration', async (t) => {
  const projectDir = await mkdtemp(join(process.cwd(), 'upwind-fixture-'));
  t.after(() => rm(projectDir, { recursive: true, force: true }));
  await writeFile(
    join(projectDir, 'phinbel.config.ts'),
    "throw new Error('Unexpected config load')",
  );
  const host = phinbel()({ name: 'test', modifyConfig: () => ({ applied: true }) });
  const dev = await host.modifyConfig(
    {},
    { ...context, projectDir, phase: 'phase-development-server' },
  );
  assert.deepEqual(dev, { applied: true });
  t.mock.property(process, 'env', { ...process.env, UPWIND_BUILD_TARGET: 'node' });
  assert.deepEqual(await host.modifyConfig({}, { ...context, projectDir }), { applied: true });
});

async function buildNext(t, root, bundler, overrides, config = {}) {
  const useBridge = bundler === 'turbopack';
  if (useBridge) {
    await writeFile(
      join(root, 'phinbel.config.ts'),
      `
        const overrides: Record<string, string> = ${JSON.stringify(overrides)}
        export default { overrides }
      `,
    );
  } else {
    await writeFile(
      join(root, 'adapter.mjs'),
      `
        import upwind from '@stayingupwind/adapter'
        import phinbel from 'phinbel/upwind'
        export default phinbel({ overrides: ${JSON.stringify(overrides)} })(upwind)
      `,
    );
  }
  const adapter = useBridge ? 'phinbel/upwind/adapter' : './adapter.mjs';
  await writeFile(
    join(root, 'next.config.mjs'),
    `
      import { createRequire } from 'node:module'
      export default {
        adapterPath: createRequire(import.meta.url).resolve('${adapter}'),
        ...${JSON.stringify({ ...config, experimental: { cpus: 1, ...config.experimental } })}
      }
    `,
  );
  await runNextBuild(t, root, bundler);
}

async function runNextBuild(t, root, bundler) {
  await promisify(execFile)(
    process.execPath,
    [require.resolve('next/dist/bin/next'), 'build', root, '--' + bundler],
    {
      // Run from the workspace, as with next build apps/web.
      cwd: process.cwd(),
      env: { ...process.env, NEXT_TELEMETRY_DISABLED: '1', UPWIND_TELEMETRY_DISABLED: '1' },
      maxBuffer: 2 ** 22,
      signal: t.signal,
    },
  );
}

const clientOverrides = {
  'client-widget': './widget.js',
  'widget-label': './worker-label.mjs',
};

async function clientFixture(root, page) {
  await mkdir(join(root, 'app'));
  await writeFile(
    join(root, 'app/layout.js'),
    `
      import label from 'widget-label'
      export default function Layout({ children }) {
        return <html><body><strong>{label()}</strong>{children}</body></html>
      }
    `,
  );
  await writeFile(join(root, 'app/page.js'), page);
  // The same plain helper belongs to the server layout and the widget's
  // client graph. Only the widget declares the client boundary.
  const helper = join(root, 'node_modules/widget-label');
  await mkdir(helper, { recursive: true });
  await writeFile(join(helper, 'package.json'), '{"name":"widget-label","main":"index.mjs"}');
  await writeFile(join(helper, 'index.mjs'), "export default () => 'original-helper'");
  await writeFile(join(root, 'worker-label.mjs'), "export default () => 'worker-helper'");
  const widget = join(root, 'node_modules/client-widget');
  await mkdir(widget, { recursive: true });
  await writeFile(join(widget, 'package.json'), '{"name":"client-widget","main":"index.js"}');
  const component = (marker) => `
    import { createElement, useState } from 'react'
    import helper from 'widget-label'
    export default function Widget() {
      const [label] = useState('${marker}')
      return createElement('div', null,
        createElement('span', null, label),
        createElement('em', null, helper()),
      )
    }
  `;
  await writeFile(join(widget, 'index.js'), `'use client';${component('original-widget')}`);
  await writeFile(join(root, 'widget.js'), component('replacement-widget'));
}

async function checkClientPage(root) {
  const server = join(root, '.next/server');
  const page = (await readdir(server, { recursive: true })).find((file) =>
    file.endsWith('index.html'),
  );
  assert.ok(page, 'Next.js prerendered the App Router page');
  const html = await readFile(join(server, page), 'utf8');
  assert.match(html, /<span>original-widget<\/span>/);
  assert.doesNotMatch(html, /replacement-widget/);
  assert.match(html, /<em>original-helper<\/em>/);
  assert.match(html, /<strong>worker-helper<\/strong>/);

  const chunks = join(root, '.next/static');
  const scripts = (await readdir(chunks, { recursive: true })).filter((file) =>
    file.endsWith('.js'),
  );
  const client = await Promise.all(scripts.map((file) => readFile(join(chunks, file), 'utf8')));
  assert.ok(client.some((code) => code.includes('original-widget')));
  assert.ok(client.every((code) => !code.includes('replacement-widget')));
  assert.ok(client.some((code) => code.includes('original-helper')));
  assert.ok(client.every((code) => !code.includes('worker-helper')));
  return html;
}

// Cache Components is incompatible with the Edge runtime in the route fixture.
test(
  'next build --turbopack preserves client boundaries and refreshes cached conditional overrides',
  {
    skip: process.env.PHINBEL_UPWIND_E2E !== '1',
    timeout: 480_000,
  },
  async (t) => {
    const root = await mkdtemp(join(process.cwd(), 'upwind-fixture-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    await clientFixture(
      root,
      `
        import Widget from 'client-widget'
        import condition from 'condition-probe'
        import value from 'conditional-dep'
        import bundled from 'module-probe'
        import selected from 'module-dep'
        import extension from 'extension-probe'
        import entry from 'extension-dep'
        import sibling from 'extension-dep/helper.js'
        export default function Page() {
          return <main>
            <Widget /><p>{condition}</p><p>{value}</p>
            <p>{bundled}</p><p>{selected}</p>
            <p>{extension}</p><p>{entry}</p><p>{sibling}</p>
          </main>
        }
      `,
    );
    // Each control package proves that Next selected the branch in question.
    for (const [name, condition] of [
      ['conditional-dep', 'next-js'],
      ['condition-probe', 'next-js'],
      ['module-dep', 'module'],
      ['module-probe', 'module'],
    ]) {
      const dir = join(root, 'node_modules', name);
      await mkdir(dir);
      await writeFile(
        join(dir, 'package.json'),
        JSON.stringify({ name, exports: { [condition]: './next.mjs', default: './default.mjs' } }),
      );
      await writeFile(join(dir, 'next.mjs'), `export default '${name}-${condition}'`);
      await writeFile(join(dir, 'default.mjs'), `export default '${name}-default'`);
    }
    // Next transpiles both packages, but Phinbel only overrides extension-dep.
    for (const name of ['extension-dep', 'extension-probe']) {
      const dir = join(root, 'node_modules', name);
      await mkdir(dir);
      await writeFile(join(dir, 'package.json'), JSON.stringify({ name, main: './index' }));
      await writeFile(join(dir, 'index.ts'), `export default '${name}-ts'`);
      await writeFile(join(dir, 'index.js'), `export default '${name}-js'`);
    }
    await writeFile(join(root, 'node_modules/extension-dep/helper.js'), "export default 'helper'");
    const target = join(root, 'node_modules/worker-adapter');
    await mkdir(target);
    for (const version of ['v1', 'v2']) {
      await writeFile(join(target, version + '.js'), `export default 'worker-${version}'`);
    }
    const selectWorker = (version) =>
      writeFile(
        join(target, 'package.json'),
        JSON.stringify({
          name: 'worker-adapter',
          type: 'module',
          exports: { workerd: `./${version}.js`, default: './v1.js' },
        }),
      );
    await selectWorker('v1');
    await writeFile(join(root, 'bundled.mjs'), "export default 'module-override'");
    await writeFile(join(root, 'extension.mjs'), "export default 'extension-override'");
    await buildNext(
      t,
      root,
      'turbopack',
      {
        ...clientOverrides,
        'conditional-dep': 'worker-adapter',
        'extension-dep': './extension.mjs',
        'module-dep': './bundled.mjs',
      },
      {
        cacheComponents: true,
        partialPrefetching: true,
        experimental: { turbopackFileSystemCacheForBuild: true },
        transpilePackages: ['extension-probe', 'module-probe'],
      },
    );
    const html = await checkClientPage(root);
    assert.match(html, /<p>condition-probe-next-js<\/p>/);
    assert.match(html, /<p>worker-v1<\/p>/);
    assert.doesNotMatch(html, /conditional-dep-(next-js|default)/);
    assert.match(html, /<p>module-probe-module<\/p><p>module-override<\/p>/);
    assert.match(html, /<p>extension-probe-ts<\/p>/);
    assert.match(html, /<p>extension-override<\/p><p>helper<\/p>/);

    // Reuse the production cache with both files intact. Only package.json changes.
    await selectWorker('v2');
    await runNextBuild(t, root, 'turbopack');
    const rebuilt = await checkClientPage(root);
    assert.match(rebuilt, /<p>worker-v2<\/p>/);
    assert.doesNotMatch(rebuilt, /worker-v1/);
  },
);

// A throwing entry makes a missed rewrite fail during static generation.
// This uses the real JS fallback and the published Upwind adapter.
for (const bundler of ['turbopack', 'webpack']) {
  test(
    `next build --${bundler} hands the rewritten server route to Upwind`,
    {
      skip: process.env.PHINBEL_UPWIND_E2E !== '1',
      timeout: 240_000,
    },
    async (t) => {
      const root = await mkdtemp(join(process.cwd(), 'upwind-fixture-'));
      t.after(() => rm(root, { recursive: true, force: true }));
      await esmFixture(root);
      const consumer = join(root, 'node_modules/consumer');
      const dep = join(consumer, 'node_modules/fast-crc32c');
      await mkdir(join(dep, 'impls'), { recursive: true });
      await writeFile(
        join(consumer, 'package.json'),
        JSON.stringify({
          name: 'consumer',
          version: '1.0.0',
          main: 'index.js',
          dependencies: {
            'fast-crc32c': '2.0.0',
            bcrypt: '6.0.0',
            'crc-native': '1.1.9',
            '@node-rs/crc32': '1.10.8',
          },
        }),
      );
      await writeFile(
        join(consumer, 'index.js'),
        "module.exports = [require('fast-crc32c'), require('bcrypt'), require('crc-native'), require('@node-rs/crc32')]",
      );
      const external = join(root, 'node_modules/bcrypt');
      await mkdir(external);
      await writeFile(
        join(external, 'package.json'),
        JSON.stringify({
          name: 'bcrypt',
          version: '6.0.0',
          main: 'index.js',
        }),
      );
      await writeFile(join(external, 'index.js'), "throw new Error('Next externalized bcrypt')");
      await writeFile(join(root, 'fallback.cjs'), "module.exports = 'override'");
      await writeFile(
        join(dep, 'package.json'),
        JSON.stringify({
          name: 'fast-crc32c',
          version: '2.0.0',
          main: 'loader.js',
        }),
      );
      await writeFile(
        join(dep, 'loader.js'),
        "throw new Error('Phinbel missed the transitive dependency')",
      );
      await writeFile(
        join(dep, 'impls/js_crc32c.js'),
        await readFile(require.resolve('fast-crc32c/impls/js_crc32c.js')),
      );
      // Exercise a real Edge compilation. The unresolved imports are only
      // reachable if Next keeps an original entry instead of the override.
      const edge = join(root, 'node_modules/edge-dep');
      await mkdir(edge);
      await writeFile(
        join(edge, 'package.json'),
        JSON.stringify({
          name: 'edge-dep',
          exports: { 'edge-light': './edge.mjs', default: './node.mjs' },
        }),
      );
      for (const file of ['edge.mjs', 'node.mjs']) {
        await writeFile(
          join(edge, file),
          "import './must-be-replaced.js'; export default 'original'",
        );
      }
      await writeFile(join(root, 'edge-worker.mjs'), "export default 'phinbel-edge-replacement'");
      const overrides = {
        bcrypt: './fallback.cjs',
        'edge-dep': './edge-worker.mjs',
        ...esmOverrides,
      };
      // Exercise both the App Router and Pages Router Edge compilers.
      if (bundler === 'turbopack') {
        await mkdir(join(root, 'app/edge'), { recursive: true });
        await writeFile(
          join(root, 'app/edge/route.js'),
          `
          import value from 'edge-dep'
          export const runtime = 'edge'
          export function GET() { return new Response(value) }
        `,
        );
      } else {
        await clientFixture(
          root,
          "import Widget from 'client-widget'; export default function Page() { return <Widget /> }",
        );
        Object.assign(overrides, clientOverrides);
        await mkdir(join(root, 'pages/api'), { recursive: true });
        await writeFile(
          join(root, 'pages/api/edge.js'),
          `
          import value from 'edge-dep'
          export const config = { runtime: 'edge' }
          export default function handler() { return new Response(value) }
        `,
        );
      }
      await mkdir(join(root, 'app/checksum'), { recursive: true });
      await writeFile(
        join(root, 'app/checksum/route.js'),
        `
      import pair from 'consumer'
      import bigint, { toBigIntBE } from '@vekexasia/bigint-buffer2'
      import { toBase64 } from '@smithy/util-base64'
      import { toUtf8 } from '@smithy/util-utf8'
      import { fromUtf8 } from '@aws-sdk/util-utf8-node'
      import server from 'server-dep'
      import extra from 'server-dep/extra'
      import { value } from 'named-dep'
      import { child } from 'named-dep/child.js'
      import invoke from 'typed-cjs'
      import { client } from 'redis'
      import { helper } from 'redis/helper'
      export const dynamic = 'force-static'
      export function GET() {
        const checksum = pair[0].calculate('123456789')
        const bytes = bigint.toBufferBE(BigInt(checksum), 4)
        const direct = pair[2].crc32(Buffer.from('123456789'))
        const adapted = pair[3].crc32c('56789', pair[3].crc32c('1234'))
        return new Response([
          toBigIntBE(bytes).toString(16), bigint.getImplementation(), pair[1],
          direct.toString(16), adapted.toString(16), toBase64(toUtf8(fromUtf8('☕'))),
          server, value, extra, client, helper, child, invoke()
        ].join(':'))
      }
    `,
      );
      await buildNext(t, root, bundler, overrides);
      if (bundler === 'webpack') await checkClientPage(root);
      const server = join(root, '.next/server');
      const body = (await readdir(server, { recursive: true })).find((file) =>
        file.endsWith('checksum.body'),
      );
      assert.ok(body, 'Next.js generated the checksum route');
      assert.equal(
        await readFile(join(server, body), 'utf8'),
        'e3069283:js:override:cbf43926:e3069283:4piV:server:named:extra:worker:helper:child:invoked',
      );
      const bundle = JSON.parse(await readFile(join(root, '.arkor/bundle.json'), 'utf8'));
      assert.ok(Object.keys(bundle.functions).length);
    },
  );
}
