import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';

const cli = join(import.meta.dirname, '../dist/cli.js');

test('add promotes a scoped dev dependency with offline npm and builds its override subpath', async (t) => {
  const root = mkdtempSync(join(import.meta.dirname, 'cli-add-npm-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const read = (path) => readFileSync(join(root, path), 'utf8');
  const write = (path, data) =>
    writeFileSync(join(root, path), typeof data === 'string' ? data : JSON.stringify(data));
  function run(...args) {
    const result = spawnSync(process.execPath, [cli, ...args, '--json'], {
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
    return JSON.parse(result.stdout);
  }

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

  const first = run('add');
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
