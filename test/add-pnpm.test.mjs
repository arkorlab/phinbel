import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';

import { spawnSync } from 'cross-spawn';

import projectManifest from '../package.json' with { type: 'json' };

const cli = join(import.meta.dirname, '../dist/cli.js');

function project(t) {
  // Keep the pnpm workspace, store and links independent of the host checkout.
  const dir = mkdtempSync(join(tmpdir(), 'phinbel-pnpm-'));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));
  const root = join(dir, 'app');
  const read = (file) => readFileSync(join(root, file), 'utf8');
  function write(file, value) {
    const path = join(root, file);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, typeof value === 'string' ? value : JSON.stringify(value));
  }
  function exec(command, ...args) {
    const result = spawnSync(command, args, {
      cwd: root,
      encoding: 'utf8',
      env: {
        ...process.env,
        CI: 'true',
        PNPM_CONFIG_OFFLINE: 'true',
        // Use the installed pnpm. Resolving the fixture's packageManager pin
        // would need registry metadata even for an entirely local install.
        PNPM_CONFIG_PM_ON_FAIL: 'ignore',
        PNPM_CONFIG_CACHE_DIR: join(dir, 'cache'),
        PNPM_CONFIG_STORE_DIR: join(dir, 'store'),
        COREPACK_ENABLE_NETWORK: '0',
      },
    });
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr + result.stdout);
    return result.stdout;
  }
  const run = (...args) => JSON.parse(exec(process.execPath, cli, ...args, '--json'));
  return { root, read, write, run, exec };
}

test('offline pnpm promotion updates the importer and survives a frozen production install', async (t) => {
  const { root, read, write, run, exec } = project(t);
  const shim = '@fixture/shim';
  write('package.json', {
    name: 'app',
    packageManager: projectManifest.packageManager,
    private: true,
    devDependencies: { [shim]: 'file:shim', unrelated: 'file:unrelated' },
    scripts: { postinstall: 'node -e "process.exit(1)"' },
  });
  write('shim/package.json', {
    name: shim,
    version: '1.0.0',
    exports: { './worker': './index.mjs' },
  });
  write('shim/index.mjs', "export default 'worker'");
  write('unrelated/package.json', { name: 'unrelated', version: '1.0.0' });
  write('phinbel.json', { overrides: { legacy: shim + '/worker' } });
  write('index.mjs', "export { default } from 'legacy'");
  exec('pnpm', 'install', '--offline', '--no-frozen-lockfile', '--ignore-scripts');
  const before = read('pnpm-lock.yaml');

  const report = run('add');
  assert.equal(report.packageManager, 'pnpm');
  assert.deepEqual(report.added, [shim]);
  const manifest = JSON.parse(read('package.json'));
  assert.deepEqual(manifest.dependencies, { [shim]: 'file:shim' });
  assert.deepEqual(manifest.devDependencies, { unrelated: 'file:unrelated' });
  assert.notEqual(read('pnpm-lock.yaml'), before);

  exec('pnpm', 'install', '--offline', '--prod', '--frozen-lockfile', '--ignore-scripts');
  assert.equal(existsSync(join(root, 'node_modules/unrelated')), false);
  assert.deepEqual(run('add').skipped, [shim]);
  run('build', 'index.mjs', '-o', 'bundle.mjs');
  assert.equal((await import(pathToFileURL(join(root, 'bundle.mjs')))).default, 'worker');
});

test('offline pnpm add links a missing replacement at the workspace root', (t) => {
  const { root, read, write, run } = project(t);
  write('package.json', {
    name: 'app',
    packageManager: projectManifest.packageManager,
    private: true,
    scripts: { postinstall: 'node -e "process.exit(1)"' },
  });
  write('pnpm-workspace.yaml', "packages: ['packages/*']\nlinkWorkspacePackages: true\n");
  write('packages/shim/package.json', { name: '@fixture/shim', version: '1.0.0' });
  write('phinbel.json', { overrides: { legacy: '@fixture/shim' } });

  const report = run('add');
  assert.equal(report.packageManager, 'pnpm');
  assert.deepEqual(report.added, ['@fixture/shim']);
  assert.match(JSON.parse(read('package.json')).dependencies['@fixture/shim'], /^workspace:/);
  assert.ok(existsSync(join(root, 'node_modules/@fixture/shim/package.json')));
});
