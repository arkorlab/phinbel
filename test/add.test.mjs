import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import test from 'node:test';

const cli = join(import.meta.dirname, '../dist/cli.js');

function project(t) {
  const root = mkdtempSync(join(tmpdir(), 'phinbel-add-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  function write(file, content) {
    const path = join(root, file);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, typeof content === 'string' ? content : JSON.stringify(content), {
      mode: 0o755,
    });
  }
  const read = (file) => readFileSync(join(root, file), 'utf8');
  const exists = (file) => existsSync(join(root, file));
  function run(status, ...args) {
    const result = spawnSync(process.execPath, [cli, ...args, '--json'], {
      cwd: root,
      encoding: 'utf8',
      env: {
        ...process.env,
        PATH: join(root, 'bin') + delimiter + process.env.PATH,
        PNPM_CONFIG_OFFLINE: 'true',
        npm_config_offline: 'true',
      },
    });
    assert.ifError(result.error);
    assert.equal(result.status, status, result.stderr + result.stdout);
    return JSON.parse(result.stdout);
  }
  return { root, write, read, exists, run };
}

test('add defaults to pnpm while respecting lockfiles and explicit managers', (t) => {
  const { write, run } = project(t);
  write('.git/HEAD', 'ref: refs/heads/main');
  write('package.json', { private: true });
  const preview = (...args) => run(0, 'add', '--dry-run', ...args).packageManager;
  assert.equal(preview(), 'pnpm');
  write('yarn.lock', '');
  assert.equal(preview(), 'yarn');
  for (const pm of ['npm', 'pnpm', 'yarn', 'bun']) {
    assert.equal(preview('--package-manager', pm), pm);
  }
});

test('add previews configured replacements without installing or requiring an app entry', (t) => {
  const { root, write, read, exists, run } = project(t);
  const manifest = JSON.stringify({
    name: 'app',
    packageManager: 'pnpm@12.18.0',
    dependencies: { old: '^1' },
    devDependencies: { dev: '~2' },
    optionalDependencies: { optional: '*' },
    peerDependencies: { peer: '>=1' },
  });
  write('app/package.json', manifest);
  write('app/package-lock.json', '{}');
  write('app/shim.ts', "import 'dev'; import '@scope/pkg/feature'; import 'extra'; throw Error()");
  write('custom.json', {
    root: './app',
    exclude: ['excluded'],
    overrides: {
      a: '@scope/pkg/entry',
      b: './shim.ts',
      c: 'old',
      d: 'optional',
      e: 'peer',
      f: 'app/subpath',
      excluded: 'untouched',
    },
  });
  write('bin/pnpm', '#!/bin/sh\ntouch called\nexit 1');
  const report = run(0, 'add', '-c', 'custom.json', '--dry-run');
  assert.deepEqual(report, {
    command: 'add',
    root: join(root, 'app'),
    dryRun: true,
    packageManager: 'pnpm',
    packages: ['@scope/pkg', 'dev', 'extra'],
    skipped: ['app', 'old', 'optional', 'peer'],
    added: [],
    errors: [],
  });
  assert.equal(read('app/package.json'), manifest);
  assert.equal(read('app/package-lock.json'), '{}');
  assert.equal(exists('app/called'), false);
});

test('add detects a workspace lockfile and saves package roots in the requested project', (t) => {
  const { write, read, exists, run } = project(t);
  write('pnpm-lock.yaml', '');
  write('pnpm-workspace.yaml', "packages: ['apps/*']");
  write('apps/worker/package.json', { devDependencies: { dev: 'workspace:^' } });
  write('phinbel.json', {
    root: 'apps/worker',
    overrides: { a: 'shim/lib', b: 'shim', c: '@org/worker/node', d: 'dev', e: '--unsafe' },
  });
  write(
    'bin/pnpm',
    `#!/usr/bin/env node
    const fs = require('node:fs');
    const pkg = JSON.parse(fs.readFileSync('package.json'));
    fs.writeFileSync('args.json', JSON.stringify(process.argv.slice(2)));
    for (const name of process.argv.slice(2).filter(n => !n.startsWith('-') && n !== 'add')) {
      pkg.dependencies[name] = '^1.0.0';
    }
    fs.writeFileSync('package.json', JSON.stringify(pkg));
    console.log('package manager output');
  `,
  );
  const report = run(0, 'add');
  assert.equal(report.packageManager, 'pnpm');
  assert.deepEqual(report.added, ['@org/worker', 'dev', 'shim']);
  assert.deepEqual(JSON.parse(read('apps/worker/args.json')), [
    'add',
    '--save-prod',
    '--ignore-scripts',
    '@org/worker',
    'shim',
  ]);
  assert.equal(JSON.parse(read('apps/worker/package.json')).dependencies.dev, 'workspace:^');
  assert.equal(exists('package.json'), false);
});

test('manager failure restores uncommitted promotions and keeps JSON machine-readable', (t) => {
  const { write, read, run } = project(t);
  const manifest = '{\r\n\t"devDependencies": {"shim":"1.2.3"}\r\n}\r\n';
  write('package.json', manifest);
  write('phinbel.json', { overrides: { old: 'shim', next: 'missing' } });
  write('yarn.lock', '');
  write('bun.lock', '');
  assert.match(run(2, 'add').errors[0], /--package-manager/);
  write('bin/bun', '#!/bin/sh\necho log\necho "install failed" >&2\nexit 1');
  const report = run(1, 'add', '--package-manager', 'bun');
  assert.equal(report.packageManager, 'bun');
  assert.deepEqual(report.added, []);
  assert.match(report.errors[0], /install failed/);
  assert.equal(read('package.json'), manifest);
});

test('add is a no-op for built-in rules and refuses invalid projects and arguments', (t) => {
  const { write, exists, run } = project(t);
  assert.match(run(2, 'add').errors[0], /package.json/);
  write('package.json', {});
  write('bin/pnpm', '#!/bin/sh\ntouch called\nexit 1');
  assert.deepEqual(run(0, 'add').packages, []);
  assert.equal(exists('called'), false);
  for (const args of [
    ['add', 'entry.js'],
    ['add', '--strict'],
    ['add', '-o', 'out'],
    ['check', '--dry-run'],
    ['add', '--package-manager', 'constructor'],
  ]) {
    assert.ok(run(2, ...args).errors.length);
  }
});
