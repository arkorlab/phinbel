import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';

import { replacementPackages } from '../dist/replacements.js';

function project(t) {
  const root = mkdtempSync(join(tmpdir(), 'phinbel-replacements-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  function add(name, contents) {
    const file = join(root, name);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, contents);
    return file;
  }
  return { root, add };
}

test('discovers installed and missing explicit replacements by bare registry name', async (t) => {
  const { root, add } = project(t);
  add('node_modules/installed/package.json', '{"name":"installed","version":"1.0.0"}');
  assert.deepEqual(await replacementPackages({}, root), []);
  const options = {
    mode: 'audit',
    exclude: ['disabled'],
    overrides: {
      legacy: 'zeta/path.js',
      another: '@scope/adapter/helpers',
      existing: 'installed',
      duplicate: '@scope/adapter',
      processShim: 'process/browser',
      bufferShim: 'buffer/',
      disabled: 'excluded',
      missing: './missing.js',
    },
  };
  assert.deepEqual(await replacementPackages(options, root), [
    '@scope/adapter',
    'buffer',
    'installed',
    'process',
    'zeta',
  ]);
});

test('scans both module and main for directory overrides alongside literal hash paths', async (t) => {
  const { root, add } = project(t);
  add('adapter/package.json', '{"module":"./esm.mjs","main":"./cjs.cjs"}');
  add('adapter/esm.mjs', "export * from 'esm-shim'");
  add('adapter/cjs.cjs', "module.exports = require('cjs-shim')");
  const absolute = add('shim#local.ts', "import 'hash-shim'");
  const overrides = { dual: './adapter', local: absolute, pending: 'uninstalled' };
  assert.deepEqual(await replacementPackages({ overrides }, root), [
    'cjs-shim',
    'esm-shim',
    'hash-shim',
    'uninstalled',
  ]);
});

test('discards non-registry, runtime and unsafe replacement specifiers', async (t) => {
  const { root } = project(t);
  const specs = [
    'node:buffer',
    'fs/promises',
    'cloudflare:workers',
    'workerd:fixture',
    '#local',
    '@/local',
    '~/local',
    '../adapter.js',
    'C:\\app\\shim.ts',
    '--ignore-scripts',
    '-D',
    '@scope/-flag',
    'pkg@latest',
    'package;whoami',
    'pkg/../another',
    'git+ssh://git@github.com/a/b.git',
    'github:user/repo',
    'owner/repo.git',
    'git@github.com:owner/repo',
    'https://example.com/dep',
    'file:./dep',
    'npm:alias',
    'workspace:*',
    'dep#ref',
    'dep?raw',
  ];
  const overrides = Object.fromEntries(specs.map((target, index) => ['source' + index, target]));
  assert.deepEqual(await replacementPackages({ overrides }, root), []);
});

test('bare built-ins only request declared shims and node: stays external', async (t) => {
  const { root, add } = project(t);
  add('adapter.mjs', "import 'events'; import 'node:buffer'; import 'fs/promises'");
  const options = { overrides: { legacy: './adapter.mjs' }, nodeCompat: false };
  assert.deepEqual(await replacementPackages(options, root), []);
  assert.deepEqual(await replacementPackages(options, root, new Set(['events', 'buffer'])), [
    'events',
  ]);
});

test('follows local JS and TS adapter imports without evaluating modules or bundling packages', async (t) => {
  const { root, add } = project(t);
  add('tsconfig.json', '{"compilerOptions":{"paths":{"local/*":["./helpers/*"]}}}');
  add(
    'adapters/shim.ts',
    `
    import type { Type } from 'types-only'
    import 'local/alias'
    export * from '../helpers/nested.js'
    import 'node:fs'
    import 'cloudflare:workers'
    import 'legacy'
    throw new Error('must not execute')
  `,
  );
  add('helpers/alias.ts', "export * from 'aliased-dep'");
  add(
    'helpers/nested.js',
    "export * from '@scope/pkg/submodule'; import 'external'; import('./leaf.mjs')",
  );
  add('helpers/leaf.mjs', "import 'leaf-package'");
  add('node_modules/external/index.js', "import 'external-transitive'");
  const absolute = add('more/shim.cjs', "module.exports = require('cjs-package/path')");
  add('disabled.js', "import 'excluded'");
  add('directory/index.ts', "import 'directory-dep'");
  const overrides = {
    a: './adapters/shim.ts',
    b: absolute,
    legacy: 'new-dep',
    directory: './directory',
    disabled: './disabled.js',
  };
  const names = await replacementPackages({ overrides, exclude: ['disabled'] }, root);
  assert.deepEqual(names, [
    '@scope/pkg',
    'aliased-dep',
    'cjs-package',
    'directory-dep',
    'external',
    'leaf-package',
    'new-dep',
  ]);
  assert.equal(existsSync(join(root, '.phinbel-scan')), false);
});
