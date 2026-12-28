import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';

const repo = dirname(import.meta.dirname);

function consumer(t) {
  // Resolve the public exports as an installed package, with the repository's
  // node_modules providing its dependencies. Avoid changing the test runner's cwd.
  const root = mkdtempSync(join(import.meta.dirname, 'cli-config-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const installed = join(root, 'node_modules/phinbel');
  cpSync(join(repo, 'dist'), join(installed, 'dist'), { recursive: true });
  copyFileSync(join(repo, 'package.json'), join(installed, 'package.json'));
  function write(name, contents) {
    const path = join(root, name);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, contents);
  }
  function run(status, ...args) {
    const result = spawnSync(process.execPath, args, { cwd: root, encoding: 'utf8' });
    assert.ifError(result.error);
    assert.equal(result.status, status, result.stderr + result.stdout);
    return JSON.parse(result.stdout);
  }
  function cli(status, ...args) {
    return run(status, join(installed, 'dist/cli.js'), ...args, '--json');
  }
  write('package.json', '{"name":"consumer-app","private":true,"type":"module"}');
  write('index.js', "export { default } from 'consumer'");
  write('node_modules/consumer/package.json', '{"name":"consumer","main":"index.cjs"}');
  write('node_modules/consumer/index.cjs', "module.exports = require('legacy')");
  write('node_modules/legacy/package.json', '{"name":"legacy","main":"index.cjs"}');
  write('node_modules/legacy/index.cjs', "module.exports = 'original'");
  return { root, write, run, cli };
}

test('check, build and add choose phinbel.config.ts over phinbel.json', async (t) => {
  const { root, write, cli } = consumer(t);
  write('phinbel.json', '{"mode":"audit","overrides":{"legacy":"wrong-package"}}');
  write(
    'phinbel.config.ts',
    `
    import { defineConfig } from 'phinbel'
    const target: string = './adapter.cjs'
    export default defineConfig({
      mode: 'strict',
      overrides: { legacy: target, other: '@scope/typed/feature' },
    })
  `,
  );
  write('adapter.cjs', "module.exports = 'typed'");
  const checked = cli(0, 'check');
  assert.equal(checked.mode, 'strict');
  assert.equal(checked.findings[0].replacement, join(root, 'adapter.cjs'));
  cli(0, 'build', 'index.js', '-o', 'bundle.mjs');
  assert.equal((await import(pathToFileURL(join(root, 'bundle.mjs')))).default, 'typed');
  assert.deepEqual(cli(0, 'add', '--dry-run').packages, ['@scope/typed']);
});

test('explicit TypeScript config wins and resolves root relative to its own directory', async (t) => {
  const { root, write, cli } = consumer(t);
  write('phinbel.config.ts', "throw new Error('The default config must not run')");
  write(
    'settings/custom.ts',
    `
    import { defineConfig } from 'phinbel/config'
    export default defineConfig({
      root: './app',
      overrides: { legacy: './shim.cjs', another: 'custom-dep' },
    })
  `,
  );
  write('settings/app/package.json', '{"name":"nested-app","private":true}');
  write('settings/app/shim.cjs', "module.exports = 'nested'");
  cli(0, 'build', 'index.js', '-o', 'bundle.mjs', '--config', 'settings/custom.ts');
  assert.equal((await import(pathToFileURL(join(root, 'bundle.mjs')))).default, 'nested');
  const preview = cli(0, 'add', '--dry-run', '-c', 'settings/custom.ts');
  assert.equal(preview.root, join(root, 'settings/app'));
  assert.deepEqual(preview.packages, ['custom-dep']);
});

test('no configuration uses defaults and a standalone phinbel.json is still discovered', (t) => {
  const { write, cli } = consumer(t);
  const defaults = cli(0, 'check');
  assert.equal(defaults.mode, 'safe');
  assert.deepEqual(defaults.findings, []);
  write('phinbel.json', '{"mode":"audit","overrides":{"legacy":"./adapter.cjs"}}');
  write('adapter.cjs', "module.exports = 'json'");
  const legacy = cli(0, 'check');
  assert.equal(legacy.mode, 'audit');
  assert.equal(legacy.findings[0].source, 'legacy');
});

test('a missing explicit config, malformed TypeScript and invalid options fail as config errors', (t) => {
  const { write, cli } = consumer(t);
  write('phinbel.json', '{}');
  assert.ok(cli(2, 'check', '--config', 'missing.ts').errors.length);
  write('phinbel.config.ts', 'export default { mode:');
  assert.ok(cli(2, 'check').errors.length);
  write('phinbel.config.ts', "export default { mode: 'unsupported-mode' }");
  assert.match(cli(2, 'check').errors.join(' '), /mode/);
});

test('the esbuild default factory discovers config and merges inline options by override key', (t) => {
  const { write, run } = consumer(t);
  write('phinbel.config.ts', "throw new Error('Expected config from absWorkingDir')");
  write(
    'app/phinbel.config.ts',
    `
    import { defineConfig } from 'phinbel/config'
    export default defineConfig({
      mode: 'safe',
      overrides: { legacy: './configured.cjs', stable: './kept.cjs' },
    })
  `,
  );
  write('app/configured.cjs', "module.exports = 'configured'");
  write('app/inline.cjs', "module.exports = 'inline'");
  write('app/kept.cjs', "module.exports = 'kept'");
  write('node_modules/stable/package.json', '{"name":"stable","main":"index.cjs"}');
  write('node_modules/stable/index.cjs', "module.exports = 'unchanged'");
  write(
    'app/worker.mjs',
    `
    import legacy from 'consumer'
    import stable from 'stable'
    export default [legacy, stable]
  `,
  );
  write(
    'run.mjs',
    `
    import { resolve } from 'node:path'
    import { build } from 'esbuild'
    import phinbel from 'phinbel/esbuild'
    const results = []
    for (const plugin of [
      phinbel(),
      phinbel({ overrides: { legacy: './inline.cjs' } }),
      phinbel({ mode: 'audit' }),
    ]) {
      const outfile = 'result-' + results.length + '.mjs'
      await build({
        absWorkingDir: resolve('app'),
        entryPoints: ['worker.mjs'],
        format: 'esm',
        bundle: true,
        outfile,
        plugins: [plugin],
      })
      results.push((await import('./app/' + outfile)).default)
    }
    console.log(JSON.stringify(results))
  `,
  );
  assert.deepEqual(run(0, 'run.mjs'), [
    ['configured', 'kept'],
    ['inline', 'kept'],
    ['original', 'unchanged'],
  ]);
});
