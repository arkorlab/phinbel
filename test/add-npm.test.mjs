import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';

import { spawnSync } from 'cross-spawn';

const cli = join(import.meta.dirname, '../dist/cli.js');

function project(t) {
  const root = mkdtempSync(join(tmpdir(), 'phinbel-add-npm-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const read = (path) => readFileSync(join(root, path), 'utf8');
  const write = (path, data) =>
    writeFileSync(join(root, path), typeof data === 'string' ? data : JSON.stringify(data));
  function exec(command, ...args) {
    const result = spawnSync(command, args, {
      cwd: root,
      encoding: 'utf8',
      env: {
        ...process.env,
        npm_config_offline: 'true',
        npm_config_cache: join(root, 'cache'),
        npm_config_update_notifier: 'false',
      },
    });
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr + result.stdout);
    return result.stdout;
  }
  const run = (...args) => JSON.parse(exec(process.execPath, cli, ...args, '--json'));
  return { root, read, write, run, exec };
}

test('add promotes a scoped dev dependency with offline npm and builds its override subpath', async (t) => {
  const { root, read, write, run } = project(t);
  const name = '@fixture/shim';
  write('package.json', {
    name: 'phinbel-add-fixture',
    private: true,
    dependencies: { legacy: 'file:legacy' },
    devDependencies: { [name]: 'file:shim' },
    scripts: { postinstall: 'node -e "process.exit(1)"' },
  });
  mkdirSync(join(root, 'legacy'));
  write('legacy/package.json', { name: 'legacy', version: '1.0.0', main: 'index.cjs' });
  write('legacy/index.cjs', "module.exports = 'original'");
  mkdirSync(join(root, 'shim'));
  write('shim/package.json', { name, version: '1.2.3', exports: { './worker': './worker.mjs' } });
  write('shim/worker.mjs', "export default 'replacement'");
  write('phinbel.json', { overrides: { legacy: name + '/worker' } });
  write('index.mjs', "export { default } from 'legacy'");

  const first = run('add', '--package-manager', 'npm');
  assert.equal(first.packageManager, 'npm');
  assert.deepEqual(first.added, [name]);
  const manifest = read('package.json');
  const lock = read('package-lock.json');
  const { packages } = JSON.parse(lock);
  for (const pkg of [JSON.parse(manifest), packages['']]) {
    assert.equal(pkg.dependencies[name], 'file:shim');
    assert.equal(pkg.devDependencies?.[name], undefined);
  }
  assert.ok(packages['node_modules/' + name]);

  const second = run('add');
  assert.equal(second.packageManager, 'npm');
  assert.deepEqual(second.added, []);
  assert.deepEqual(second.skipped, [name]);
  assert.equal(read('package.json'), manifest);
  assert.equal(read('package-lock.json'), lock);

  const { findings } = run('build', 'index.mjs', '-o', 'bundle.mjs');
  assert.ok(
    findings.some((f) => f.source === 'legacy' && f.version === '1.0.0' && f.action === 'replace'),
  );
  assert.equal((await import(pathToFileURL(join(root, 'bundle.mjs')))).default, 'replacement');
});

test('add keeps a bare browser shim in production and ignores explicit node: imports', async (t) => {
  const { root, read, write, run, exec } = project(t);
  write('package.json', {
    name: 'phinbel-browser-shims',
    private: true,
    devDependencies: { events: 'file:events', path: 'file:path' },
  });
  for (const name of ['events', 'path']) {
    mkdirSync(join(root, name));
    write(name + '/package.json', { name, version: '1.0.0', main: 'index.cjs' });
    write(name + '/index.cjs', `module.exports = 'browser-${name}'`);
  }
  write('phinbel.json', { nodeCompat: false, overrides: { legacy: './adapter.cjs' } });
  write('index.mjs', "export { default } from 'legacy'");
  write(
    'adapter.cjs',
    `
    let code
    try { require('node:path') } catch (error) { code = error.code }
    module.exports = [require('events'), code]
  `,
  );

  const report = run('add', '--package-manager', 'npm');
  assert.deepEqual(report.added, ['events']);
  const manifest = JSON.parse(read('package.json'));
  assert.deepEqual(manifest.dependencies, { events: 'file:events' });
  assert.deepEqual(manifest.devDependencies, { path: 'file:path' });

  exec('npm', 'ci', '--offline', '--omit=dev', '--ignore-scripts', '--no-audit', '--no-fund');
  assert.equal(existsSync(join(root, 'node_modules/path')), false);
  run('build', 'index.mjs', '-o', 'bundle.mjs');
  const bundle = await import(pathToFileURL(join(root, 'bundle.mjs')));
  assert.deepEqual(bundle.default, ['browser-events', 'MODULE_NOT_FOUND']);
});
