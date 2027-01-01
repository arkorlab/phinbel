import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import test from 'node:test';

import phinbel from 'phinbel/upwind';

const require = createRequire(import.meta.url);

async function fixture(t, manifest) {
  t.mock.property(process, 'env', { ...process.env, TURBOPACK: '1' });
  const root = await mkdtemp(join(process.cwd(), 'upwind-fixture-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dir = join(root, 'node_modules/ui');
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, 'package.json'), JSON.stringify({ name: 'ui', ...manifest }));
  await writeFile(join(root, 'worker.mjs'), "export default 'replacement'");

  function loader(cacheComponents, target = './worker.mjs', resolveExtensions) {
    const plugin = phinbel({ overrides: { ui: target } });
    const config = { cacheComponents, turbopack: { resolveExtensions } };
    plugin.modifyConfig(config, {
      phase: 'phase-production-build',
      projectDir: root,
      nextVersion: '16.5.3',
      target: 'cloudflare',
    });
    const rule = Object.entries(config.turbopack.rules).find(([key]) =>
      key.includes('/node_modules/ui/'),
    )[1];
    const [entry] = rule.loaders;
    return (file, source, getResolve, context) =>
      require(entry.loader).call(
        { resourcePath: join(dir, file), getOptions: () => entry.options, getResolve, ...context },
        source,
      );
  }
  return { dir, loader };
}

test('Next preserves client entry directives before resolving a server override', async (t) => {
  const { dir, loader } = await fixture(t, { main: 'index.tsx' });
  const file = 'index.tsx';
  await writeFile(join(dir, file), '');
  const transform = loader(false, './missing.mjs');
  for (const source of [
    "'use client'; export default () => <section />",
    String.raw`'use\x20client'; export default 1`,
    String.raw`'use\u0020client'; export default 1`,
    "'use client'; export @decorator class View { accessor value = 42 }",
    "'use client'; import data from './file.json' assert {type:'json'}; export default data",
    '/* header */ "use strict"\n// comment\n"use client"\nexport default function App() {}',
    "'use client'\n@decorator class View {}\nexport default View",
  ]) {
    assert.equal(transform(file, source), source);
  }
  const replace = loader(false);
  for (const source of [
    "/* 'use client' */ export default 1",
    "('use client'); export default 1",
    "'use client' + suffix; export default 1",
    "'use client'\n[0]; export default 1",
    "export type Value = string; 'use client'; export default 1",
    "export default function nested() { 'use client' }",
  ]) {
    assert.match(replace(file, source), /worker\.mjs/);
  }
});

test('Cache Components recognizes conditional roots only when enabled and preserves subpaths', async (t) => {
  const { dir, loader } = await fixture(t, {
    exports: {
      '.': {
        'next-js': {
          'react-server': './rsc.mjs',
          import: './import.mjs',
          require: './require.cjs',
        },
        default: './index.mjs',
      },
      './child': './child.mjs',
    },
  });
  const source = "export default 'source'";
  const conditional = ['rsc.mjs', 'import.mjs', 'require.cjs'];
  for (const file of [...conditional, 'index.mjs', 'child.mjs']) {
    await writeFile(join(dir, file), source);
  }
  const adapter = join(dir, '../adapter');
  await mkdir(adapter);
  await writeFile(
    join(adapter, 'package.json'),
    JSON.stringify({ exports: { 'next-js': './next.mjs', workerd: './worker.mjs' } }),
  );
  for (const file of ['next.mjs', 'worker.mjs']) await writeFile(join(adapter, file), source);
  const on = loader(true, 'adapter');
  const off = loader(false);
  for (const file of conditional) {
    const input = file.endsWith('.cjs') ? "module.exports = 'source'" : source;
    assert.equal(off(file, input), input);
    assert.match(on(file, input), /adapter\/worker\.mjs/);
  }
  for (const transform of [on, off]) {
    assert.match(transform('index.mjs', source), /worker\.mjs/);
    assert.equal(transform('child.mjs', source), source);
  }
});

test('Turbopack tracks manifests and missing candidates without watching whole directories', async (t) => {
  const { dir, loader } = await fixture(t, { main: 'index.mjs' });
  const source = "export default 'source'";
  await writeFile(join(dir, 'index.mjs'), source);
  const adapter = join(dir, '../adapter');
  await mkdir(adapter);
  await writeFile(join(adapter, 'package.json'), '{"main":"./worker"}');
  await writeFile(join(adapter, 'worker.ts'), source);
  const files = new Set();
  const missing = new Set();
  const transform = loader(false, 'adapter');
  const result = transform('index.mjs', source, undefined, {
    addDependency: (file) => files.add(file),
    addMissingDependency: (file) => missing.add(file),
  });
  assert.match(result, /adapter\/worker\.ts/);
  assert.ok(files.has(join(dir, 'package.json')));
  assert.ok(files.has(join(adapter, 'package.json')));
  assert.ok(missing.has(join(adapter, 'worker.js')));
  for (const directory of [adapter, dir, join(dir, '..'), join(dir, '../..')]) {
    assert.ok(!files.has(directory) && !missing.has(directory));
  }
});

test('Turbopack extension priority affects only the original package root', async (t) => {
  const { dir, loader } = await fixture(t, { main: './entry' });
  const source = "export default 'original'";
  for (const extension of ['.tsx', '.ts', '.jsx', '.js', '.mjs']) {
    await writeFile(join(dir, 'entry' + extension), source);
  }
  // A separate, extensionless Worker override retains JavaScript-first lookup.
  await writeFile(join(dir, '../../shim.js'), "export default 'worker'");
  await writeFile(join(dir, '../../shim.ts'), "export default 'wrong'");
  for (const [extensions, selected] of [
    [undefined, '.tsx'],
    [['.ts', '.tsx', '.js'], '.ts'],
    [['.js', '.tsx', '.ts'], '.js'],
    [['.mjs', '.js'], '.mjs'],
  ]) {
    const transform = loader(false, './shim', extensions);
    for (const extension of ['.tsx', '.ts', '.jsx', '.js', '.mjs']) {
      const result = transform('entry' + extension, source);
      if (extension === selected) assert.match(result, /shim\.js/);
      else assert.equal(result, source);
    }
  }
});

test('Turbopack must confirm an explicit .js entry resolves to its TypeScript sibling', async (t) => {
  const { dir, loader } = await fixture(t, { main: './entry.js' });
  const source = "export default 'original'";
  for (const file of ['entry.ts', 'entry.js', 'helper.ts'])
    await writeFile(join(dir, file), source);
  const transform = loader(false);
  const host = (file) => () => async (context, request) => {
    assert.equal(context, dir);
    assert.equal(request, 'ui');
    return join(context, file);
  };
  assert.match(await transform('entry.ts', source, host('entry.ts')), /worker\.mjs/);
  assert.equal(await transform('entry.ts', source, host('entry.js')), source);
  assert.equal(await transform('helper.ts', source, host('entry.ts')), source);
});

test('Turbopack recognizes module in exports independently of the legacy module field', async (t) => {
  const { dir, loader } = await fixture(t, {
    exports: { module: './bundled.mjs', default: './node.cjs' },
  });
  const source = "export default 'original'";
  await writeFile(join(dir, 'bundled.mjs'), source);
  await writeFile(join(dir, 'node.cjs'), "module.exports = 'node'");
  const replace = loader(false);
  assert.match(replace('bundled.mjs', source), /worker\.mjs/);
});

test('Turbopack can verify a JavaScript root selected by the host', async (t) => {
  const { dir, loader } = await fixture(t, { main: 'index.js' });
  const source = "export default 'original'";
  for (const file of ['index.js', 'custom.mjs', 'child.mjs'])
    await writeFile(join(dir, file), source);
  const replace = loader(false);
  const host = () => async () => join(dir, 'custom.mjs');
  assert.match(await replace('custom.mjs', source, host), /worker\.mjs/);
  assert.equal(await replace('child.mjs', source, host), source);
  const unmatched = () => async () => {
    throw new Error('no matching export');
  };
  assert.equal(await replace('child.mjs', source, unmatched), source);
});

test('Turbopack preserves client directives before proposed re-exports in JavaScript', async (t) => {
  const { dir, loader } = await fixture(t, { main: 'index.js' });
  const file = 'index.js';
  const replace = loader(false);
  for (const source of [
    "'use client'; export Widget from './widget'",
    "'use\\x20client'; export Widget, { style } from './widget'",
  ]) {
    await writeFile(join(dir, file), source);
    assert.equal(replace(file, source), source);
  }
});

test('builtin imports retain original positions and resolution modes through re-exports', async () => {
  const replace = require('../dist/upwind-imports.cjs');
  const file = join(import.meta.dirname, 'server.js');
  const resolver = {
    has: (id) => id === 'node:module',
    resolve: (_id, _file, _resolved, kind) => join(import.meta.dirname, kind + '.js'),
  };
  const source = [
    "const first = '🐬'; export 例, { createRequire } from 'node:module'",
    "export lib from 'node:module'",
    'const from = 1; export default from',
    "'node:module';",
    "function local(require) { return require('node:module') }",
    "const actual = require('node:module')",
  ];
  const expected = [...source];
  expected[0] = `const first = '🐬'; export 例, { createRequire } from "./import.js"`;
  expected[1] = 'export lib from "./import.js"';
  expected[5] = 'const actual = require("./require.js")';
  assert.equal(await replace(file, source.join('\n'), resolver), expected.join('\n'));
});

test('ambient require, parameter properties and hoisted var use the right binding', async () => {
  const replace = require('../dist/upwind-imports.cjs');
  const file = join(import.meta.dirname, 'server.ts');
  const resolver = {
    has: (id) => id === 'zlib',
    resolve: () => join(import.meta.dirname, 'shim.js'),
  };
  for (const prefix of ['', "export Zip from 'node:zlib';\n"]) {
    const source =
      prefix +
      [
        'declare function require(name: string): unknown;',
        'declare namespace require { function resolve(name: string): string }',
        "class C { constructor(private require: any) { require('zlib') } }",
        "function f(x=require('zlib')) { var require = local; require('zlib') }",
        "const actual = require('zlib');",
      ].join('\n');
    const expected = source
      .replace("x=require('zlib')", 'x=require("./shim.js")')
      .replace("actual = require('zlib')", 'actual = require("./shim.js")');
    assert.equal(await replace(file, source, resolver), expected);
  }
});
