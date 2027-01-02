import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { build } from 'esbuild';
import phinbel, { defaultRegistry, sourceRules } from 'phinbel';
import esbuildPlugin from 'phinbel/esbuild';

import { runtimeRules } from '../dist/rules.js';

test('a project without config or matches skips optional tooling', () => {
  // Use a fresh module cache so imports from other tests cannot mask a load.
  execFileSync(process.execPath, [
    '--input-type=module',
    '--eval',
    `
    import { registerHooks } from 'node:module'
    const deferred = new Set(['enhanced-resolve', 'unconfig', '@babel/parser', 'oxc-parser', '@typescript-eslint/scope-manager', 'es-module-lexer/js', 'unplugin', 'smol-toml', 'jsonc-parser'])
    registerHooks({
      resolve(id, context, next) {
        if (deferred.has(id)) throw new Error('Unexpected dependency: ' + id)
        return next(id, context)
      }
    })
    for (const host of ['esbuild', 'rolldown', 'rollup', 'vite', 'webpack', 'rspack', 'rsbuild']) {
      const { default: plugin } = await import('phinbel/' + host)
      const instance = plugin()
      if (host === 'esbuild') {
        const { build } = await import('esbuild')
        await build({
          stdin: { contents: 'export default 1' },
          conditions: ['workerd'],
          bundle: true,
          write: false,
          plugins: [instance],
        })
      }
    }
    const { default: upwind } = await import('phinbel/upwind')
    upwind().modifyConfig({}, { projectDir: process.cwd(), target: 'cloudflare', phase: 'phase-production-build' })
  `,
  ]);
});

test('esbuild skips resolve and load hooks for unrelated imports', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'phinbel-filters-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const pkg = join(root, 'node_modules/plain');
  await mkdir(pkg, { recursive: true });
  await writeFile(join(pkg, 'package.json'), '{"name":"plain","main":"index.js"}');
  await writeFile(join(pkg, 'index.js'), "import './local.js'; import 'plain/child.js'");
  await writeFile(join(pkg, 'local.js'), 'globalThis.local = 1');
  await writeFile(join(pkg, 'child.js'), 'globalThis.child = 2');
  const options = {
    absWorkingDir: root,
    stdin: { contents: "import 'plain'", resolveDir: root },
    bundle: true,
    write: false,
  };
  const baseline = await build(options);
  for (const factory of [esbuildPlugin, phinbel.esbuild]) {
    const plugin = factory();
    const calls = [];
    const probe = {
      name: plugin.name,
      setup(host) {
        const hooks = { ...host };
        for (const key of ['onResolve', 'onLoad']) {
          hooks[key] = (filter, handler) =>
            host[key](filter, (args) => {
              calls.push(args.path);
              return handler(args);
            });
        }
        return plugin.setup(hooks);
      },
    };
    for (const conditions of [undefined, ['workerd']]) {
      const result = await build({ ...options, conditions, plugins: [probe] });
      assert.deepEqual(calls, []);
      assert.equal(result.outputFiles[0].text, baseline.outputFiles[0].text);
    }
  }
});

test('native filters cover the active registry, literal overrides and source entries', () => {
  const options = {
    configFile: false,
    overrides: { '@scope/pkg.v1/entry.js': './shim.js' },
    exclude: ['bufferutil', 'ssh2'],
  };
  const esbuild = {};
  esbuildPlugin(options).setup({
    initialOptions: {},
    onResolve({ filter }) {
      esbuild.request = filter;
    },
    onLoad({ filter }) {
      esbuild.file = filter;
    },
  });
  const expected = new Set([
    ...defaultRegistry.rules.map((rule) => rule.name),
    ...Object.keys(defaultRegistry.unsupported),
    ...sourceRules.map((rule) => rule.name),
    ...runtimeRules.flatMap((rule) => rule.sources),
    ...Object.keys(options.overrides),
  ]);
  const plugin = phinbel.vite(options);
  plugin.configResolved({ root: process.cwd() });
  assert.ok(plugin.applyToEnvironment({ config: { consumer: 'server' }, name: 'ssr' }));
  const filters = [esbuild];
  for (const host of [plugin, phinbel.rolldown(options), phinbel.rollup(options)]) {
    filters.push({ request: host.resolveId.filter.id, file: host.transform.filter.id });
  }
  for (const { request, file } of filters) {
    for (const name of expected)
      assert.equal(request.test(name), !options.exclude.includes(name), name);
    for (const id of ['plain', './uuid', 'uuid/v4', 'uuid?raw', '@scope/pkgXv1/entryXjs']) {
      assert.ok(!request.test(id), id);
    }
    for (const { name, entries } of sourceRules) {
      for (const entry of entries) {
        const path = '/nested/node_modules/' + name + '/' + entry;
        assert.equal(file.test(path), name !== 'ssh2', path);
      }
    }
    assert.ok(!file.test('/nested/node_modules/plain/index.js'));
  }
});

test('each generated native facade externalizes its own Node imports in isolation', async () => {
  // The browser platform cannot resolve node: URLs on its own. Enable one rule
  // at a time so another facade cannot accidentally supply a missing binding.
  for (const { name, native } of runtimeRules) {
    const { metafile } = await build({
      entryPoints: [join(import.meta.dirname, '../dist', native)],
      platform: 'browser',
      format: 'esm',
      bundle: true,
      treeShaking: false,
      write: false,
      metafile: true,
      plugins: [
        esbuildPlugin({ configFile: false, nodeCompat: true, registry: { builtins: [name] } }),
      ],
    });
    const bindings = Object.values(metafile.inputs)
      .flatMap((input) => input.imports)
      .filter(({ path }) => path.startsWith('node:'));
    assert.ok(bindings.length > 0, native);
    for (const { path, external } of bindings) assert.ok(external, native + ' imports ' + path);
  }
});

test('esbuild retains internal bindings for native facades without a workerd condition', async () => {
  const result = await build({
    stdin: {
      contents:
        "export { isPartialDeepStrictEqual } from 'util'; export { findPackageJSON } from 'module'",
      resolveDir: process.cwd(),
    },
    bundle: true,
    format: 'esm',
    conditions: ['browser'],
    write: false,
    metafile: true,
    plugins: [esbuildPlugin({ configFile: false, exclude: ['node:util', 'node:module'] })],
  });
  const imports = Object.values(result.metafile.outputs)[0].imports;
  for (const name of ['node:assert', 'node:util', 'node:module', 'node:path', 'node:url']) {
    assert.ok(
      imports.some(({ path, external }) => external && path === name),
      name,
    );
  }
});

test('a disabled registry installs no esbuild hooks, but overrides still work', () => {
  const setup = (overrides, registry = false, initialOptions = {}, nodeCompat) => {
    const hooks = [];
    esbuildPlugin({ configFile: false, registry, overrides, nodeCompat }).setup({
      initialOptions,
      onResolve({ filter }) {
        hooks.push(filter);
      },
      onLoad() {
        assert.fail('inactive loader');
      },
    });
    assert.equal(initialOptions.loader, undefined);
    return hooks;
  };
  assert.deepEqual(setup(), []);
  const [filter] = setup({ legacy: './shim.js' });
  assert.ok(filter.test('legacy'));
  assert.ok(!filter.test('uuid'));
  for (const registry of [false, {}]) {
    const options = { conditions: ['workerd'], outdir: 'dist' };
    assert.deepEqual(setup({ legacy: './shim.js' }, registry, options, true), [filter]);
  }
});
