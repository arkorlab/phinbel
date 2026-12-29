import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, sep } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';

const cli = join(import.meta.dirname, '../dist/cli.js');
const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));

function project(t) {
  // Keep the app below the repository so its consumer resolves the actual
  // fast-crc32c package installed by the lockfile.
  const root = mkdtempSync(join(import.meta.dirname, 'cli-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  function add(path, content) {
    const file = join(root, path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, content);
  }
  function run(status, ...args) {
    const result = spawnSync(process.execPath, [cli, ...args], { cwd: root, encoding: 'utf8' });
    assert.ifError(result.error);
    assert.equal(result.status, status, result.stderr + result.stdout);
    return result.stdout;
  }
  return { root, add, run };
}

test('check follows transitive imports without executing the app or writing files', (t) => {
  const { root, add, run } = project(t);
  add('src/index.ts', "import './route'; throw new Error('must not run')");
  add('src/route.ts', "import 'consumer'");
  add('node_modules/consumer/package.json', '{"name":"consumer","type":"commonjs"}');
  add('node_modules/consumer/index.js', "module.exports = require('fast-crc32c')");
  const report = JSON.parse(run(0, 'check', '--json', '--strict'));
  assert.deepEqual(report.errors, []);
  const row = report.findings.find((f) => f.source === 'fast-crc32c');
  assert.equal(row.action, 'replace');
  assert.equal(row.version, '2.0.0');
  assert.deepEqual(
    row.trail.map((path) => path.split(sep).join('/')),
    ['src/index.ts', 'src/route.ts', 'node_modules/consumer/index.js'],
  );
  assert.equal(existsSync(join(root, '.phinbel-check')), false);
  assert.match(run(0, 'check'), /would replace.*fast-crc32c/);
});

test('build applies replacements, workerd exports and CommonJS builtin imports', async (t) => {
  const { root, add, run } = project(t);
  add('worker.ts', "import value from 'consumer'; export default value");
  add(
    'node_modules/consumer/package.json',
    JSON.stringify({
      name: 'consumer',
      exports: { workerd: './worker.cjs', default: './missing.js' },
    }),
  );
  add(
    'node_modules/consumer/worker.cjs',
    `
    const { basename } = require('node:path')
    const { calculate } = require('fast-crc32c')
    module.exports = calculate(basename('foo/123456789')).toString(16)
  `,
  );
  const result = JSON.parse(run(0, 'build', 'worker.ts', '--outfile', 'dist/app.mjs', '--json'));
  assert.ok(result.findings.some((f) => f.source === 'fast-crc32c' && f.action === 'replace'));
  assert.equal((await import(pathToFileURL(join(root, 'dist/app.mjs')))).default, 'e3069283');
});

test('build bridges CommonJS Worker built-ins with ESM namespace imports', (t) => {
  const { root, add, run } = project(t);
  add('worker.js', "export { default } from './consumer.cjs'");
  add(
    'consumer.cjs',
    `
    const { WorkerEntrypoint } = require('cloudflare:workers')
    const runtime = require('workerd:fixture')
    module.exports = { WorkerEntrypoint, runtime }
  `,
  );
  run(0, 'build', 'worker.js', '-o', 'worker.mjs');
  const code = readFileSync(join(root, 'worker.mjs'), 'utf8');
  assert.match(code, /import \* as \w+ from "cloudflare:workers"/);
  assert.match(code, /import \* as \w+ from "workerd:fixture"/);
  assert.doesNotMatch(code, /Dynamic require of/);
});

test('workerd without Node compatibility uses browser shims and catches optional requires', async (t) => {
  const { Miniflare } = await import('miniflare');
  const { root, add, run } = project(t);
  add('phinbel.json', '{"nodeCompat":false}');
  add(
    'worker.js',
    "import result from 'consumer'; export default { fetch: () => Response.json(result) }",
  );
  add(
    'node_modules/consumer/package.json',
    JSON.stringify({
      name: 'consumer',
      main: 'index.cjs',
      browser: { path: './browser.cjs', fs: false },
    }),
  );
  add(
    'node_modules/consumer/index.cjs',
    `
    if (globalThis.useNode) require('node:fs')
    let path
    try {
      path = require('node:path')
    } catch (error) {
      if (error.code !== 'MODULE_NOT_FOUND') throw error
      path = require('path')
    }
    module.exports = [require('events'), path, Object.keys(require('fs')).length]
  `,
  );
  add('node_modules/consumer/browser.cjs', "module.exports = 'mapped'");
  add(
    'node_modules/consumer/node_modules/events/package.json',
    '{"name":"events","main":"index.cjs"}',
  );
  add('node_modules/consumer/node_modules/events/index.cjs', "module.exports = 'installed'");
  run(0, 'build', 'worker.js', '-o', 'bundle.mjs');
  const contents = readFileSync(join(root, 'bundle.mjs'), 'utf8');
  assert.doesNotMatch(contents, /from ["']node:/);
  const worker = new Miniflare({
    enableDevRegistry: false,
    workers: [
      {
        config: {
          name: 'browser-shims',
          compatibilityDate: '2025-10-01',
          manifest: { mainModule: 'index.js', modules: { 'index.js': { type: 'esm', contents } } },
        },
      },
    ],
  });
  t.after(() => worker.dispose());
  const response = await worker.dispatchFetch('https://example.test/');
  assert.deepEqual(await response.json(), ['installed', 'mapped', 0]);
});

test('static Node imports fail with instructions when Node compatibility is disabled', (t) => {
  const { root, add, run } = project(t);
  add('phinbel.json', '{"nodeCompat":false}');
  add('worker.js', "import { basename } from 'node:path'; export default basename");
  const result = JSON.parse(run(1, 'build', 'worker.js', '-o', 'bundle.mjs', '--json'));
  assert.match(result.errors.join(' '), /node:path.*nodeCompat: false.*nodejs_compat/);
  assert.equal(existsSync(join(root, 'bundle.mjs')), false);
});

test('check distinguishes the safe-buffer fallback from keccak’s global Buffer requirement', (t) => {
  const { add, run } = project(t);
  add('index.js', "export {default} from 'keccak'");
  const check = (status) => {
    const { findings } = JSON.parse(run(status, 'check', '--strict', '--json'));
    // The browser mapping has already selected keccak JS. Its stream
    // dependency still imports safe-buffer through string_decoder.
    const safe = findings.filter((row) => row.source === 'safe-buffer');
    assert.equal(safe.length, 1);
    assert.equal(safe[0].action, 'replace');
    assert.ok(safe[0].replacement.endsWith(join('adapters', 'safe-buffer.cjs')));
    assert.ok(safe[0].trail.some((file) => file.endsWith(join('keccak', 'js.js'))));
    assert.ok(safe[0].importer.endsWith(join('string_decoder', 'lib', 'string_decoder.js')));
    return findings.filter((row) => row.source !== 'safe-buffer');
  };
  assert.deepEqual(check(0), []);
  add('phinbel.json', '{"nodeCompat":false}');
  const findings = check(1);
  assert.equal(findings.length, 1);
  assert.equal(findings[0].action, 'unsupported');
  assert.equal(findings[0].source, 'keccak');
  assert.ok(findings[0].resolved.endsWith(join('keccak', 'js.js')));
  assert.match(findings[0].reason, /Buffer/);
});

test('config overrides work for nested imports and can be selected explicitly', async (t) => {
  const { root, add, run } = project(t);
  add('worker.js', "export {default} from 'consumer'");
  add('node_modules/consumer/package.json', '{"name":"consumer","type":"commonjs"}');
  add('node_modules/consumer/index.js', "module.exports = require('legacy')");
  add('node_modules/legacy/package.json', '{"name":"legacy","version":"1.0.0","main":"index.js"}');
  add('node_modules/legacy/index.js', "module.exports = 'old'");
  add('shim.cjs', "module.exports = 'new'");
  add('phinbel.json', '{"mode":"audit","overrides":{"legacy":"./shim.cjs"}}');
  assert.match(run(0, 'build', 'worker.js', '-o', 'audit.mjs'), /would replace.*legacy/);
  assert.equal((await import(pathToFileURL(join(root, 'audit.mjs')))).default, 'old');
  add('custom.json', '{"overrides":{"legacy":"./shim.cjs"}}');
  run(0, 'build', 'worker.js', '-o', 'out.mjs', '-c', 'custom.json');
  assert.equal((await import(pathToFileURL(join(root, 'out.mjs')))).default, 'new');
});

test('--registry selects a JSON registry for transitive check, build and add', async (t) => {
  const { root, add, run } = project(t);
  add('package.json', '{"name":"app"}');
  add('index.js', "export {default} from 'consumer'");
  add('node_modules/consumer/package.json', '{"name":"consumer","main":"index.cjs"}');
  add('node_modules/consumer/index.cjs', "module.exports = require('legacy')");
  add('node_modules/legacy/package.json', '{"name":"legacy","version":"1.0.0","main":"index.cjs"}');
  add('node_modules/legacy/index.cjs', "module.exports = 'original'");
  add('node_modules/legacy/dist/worker.cjs', "module.exports = 'worker'");
  add('phinbel.json', '{"registry":{"unsupported":{"legacy":"Unsupported in this project"}}}');
  add(
    'rules/team.json',
    JSON.stringify({
      rules: [
        {
          name: 'legacy',
          version: '1.0.0',
          entry: 'index.cjs',
          replacement: 'dist/worker.cjs',
          reason: 'Use the Worker implementation',
        },
      ],
    }),
  );

  const projectReport = JSON.parse(run(1, 'check', '--strict', '--json'));
  assert.equal(projectReport.findings[0].reason, 'Unsupported in this project');
  const flags = ['--registry', 'rules/team.json', '--json'];
  const report = JSON.parse(run(0, 'check', '--strict', ...flags));
  assert.equal(report.findings[0].action, 'replace');
  assert.equal(report.findings[0].reason, 'Use the Worker implementation');
  run(0, 'build', 'index.js', '-o', 'worker.mjs', '--strict', ...flags);
  assert.equal((await import(pathToFileURL(join(root, 'worker.mjs')))).default, 'worker');
  assert.deepEqual(JSON.parse(run(0, 'add', '--dry-run', ...flags)).packages, []);
});

test('--registry none disables built-ins and default re-enables them over project config', (t) => {
  const { add, run } = project(t);
  add('index.js', "import 'bcrypt'");
  add('node_modules/bcrypt/package.json', '{"name":"bcrypt","version":"6.0.0","main":"index.cjs"}');
  add('node_modules/bcrypt/index.cjs', 'module.exports = {}');
  const args = ['check', '--strict', '--json'];
  assert.deepEqual(JSON.parse(run(0, ...args, '--registry', 'none')).findings, []);
  add('phinbel.json', '{"registry":false}');
  assert.deepEqual(JSON.parse(run(0, ...args)).findings, []);
  const report = JSON.parse(run(1, ...args, '--registry', 'default'));
  assert.equal(report.findings[0].action, 'unsupported');
});

test('registry file errors identify the path in JSON and prevent commands from running', (t) => {
  const { root, add, run } = project(t);
  add('index.js', 'export default 1');
  add('bad.json', '{');
  add('flags.json', 'false');
  add('rules.json', '{"rules":[{}]}');
  for (const [args, file] of [
    [['check'], 'missing.json'],
    [['check'], 'flags.json'],
    [['build', 'index.js', '-o', 'out.mjs'], 'rules.json'],
    [['add'], 'bad.json'],
  ]) {
    const { errors } = JSON.parse(run(2, ...args, '--registry', file, '--json'));
    assert.ok(errors[0].includes('Invalid registry ' + join(root, file)), errors[0]);
  }
  assert.equal(existsSync(join(root, 'out.mjs')), false);
});

test('CLI reports usage, config and build errors with distinct exit statuses', (t) => {
  const { add, run } = project(t);
  assert.match(run(0, '--help'), /phinbel check/);
  assert.equal(run(0, '--version').trim(), pkg.version);
  for (const args of [
    ['check'],
    ['build', 'entry.js'],
    ['check', '--outfile', 'out.js'],
    ['check', '--wrong'],
  ]) {
    assert.ok(JSON.parse(run(2, ...args, '--json')).errors.length);
  }
  assert.ok(JSON.parse(run(1, 'check', 'missing.js', '--json')).errors.length);
  add('phinbel.json', '{"mode":"invalid"}');
  assert.match(JSON.parse(run(2, 'check', 'input.js', '--json')).errors[0], /Invalid config/);
});

test('strict mode reports unsupported imports and never writes a failed bundle', (t) => {
  const { root, add, run } = project(t);
  add('index.js', "export {default} from 'better-sqlite3'");
  add(
    'node_modules/better-sqlite3/package.json',
    '{"name":"better-sqlite3","version":"12.2.0","main":"index.js"}',
  );
  add('node_modules/better-sqlite3/index.js', 'module.exports = {}');
  const report = JSON.parse(run(0, 'check', '--json'));
  assert.equal(report.findings[0].action, 'unsupported');
  assert.ok(JSON.parse(run(1, 'check', '--strict', '--json')).errors.length);
  add('phinbel.json', '{"mode":"strict"}');
  assert.ok(JSON.parse(run(1, 'build', 'index.js', '-o', 'out.mjs', '--json')).errors.length);
  assert.equal(existsSync(join(root, 'out.mjs')), false);
});

test('strict check follows the replacement graph and skips the unbundleable original', (t) => {
  const { add, run } = project(t);
  add('index.js', "import 'legacy'");
  add('node_modules/legacy/package.json', '{"name":"legacy","version":"1.0.0","main":"index.cjs"}');
  add('node_modules/legacy/index.cjs', "module.exports = require('./missing-native.node')");
  add('phinbel.json', '{"overrides":{"legacy":"./shim.cjs"}}');
  add('shim.cjs', "module.exports = require('bcrypt')");
  add('node_modules/bcrypt/package.json', '{"name":"bcrypt","version":"6.0.0","main":"index.cjs"}');
  add('node_modules/bcrypt/index.cjs', 'module.exports = {}');

  const report = JSON.parse(run(1, 'check', '--strict', '--json'));
  assert.deepEqual(report.errors, ['Unsupported dependency detected in strict mode']);
  const row = report.findings.find((f) => f.source === 'bcrypt');
  assert.equal(row.action, 'unsupported');
  assert.deepEqual(row.trail, ['index.js', 'shim.cjs']);
});

test('failed check and strict build retain importer trails through a replacement', (t) => {
  const { root, add, run } = project(t);
  add('index.js', "import './route.js'");
  add('route.js', "import 'consumer'");
  add('node_modules/consumer/package.json', '{"name":"consumer","main":"index.cjs"}');
  add('node_modules/consumer/index.cjs', "module.exports = require('legacy')");
  add('phinbel.json', '{"overrides":{"legacy":"./shim.cjs"}}');
  add('shim.cjs', "module.exports = require('better-sqlite3')");
  add('node_modules/better-sqlite3/package.json', '{"name":"better-sqlite3","main":"index.cjs"}');
  add('node_modules/better-sqlite3/index.cjs', "module.exports = require('./missing.node')");

  for (const args of [['check'], ['build', 'index.js', '--strict', '-o', 'out.mjs']]) {
    const report = JSON.parse(run(1, ...args, '--json'));
    assert.equal(report.findings.length, 2);
    const row = report.findings.find((item) => item.source === 'better-sqlite3');
    assert.deepEqual(
      row.trail.map((path) => path.split(sep).join('/')),
      ['index.js', 'route.js', 'node_modules/consumer/index.cjs', 'shim.cjs'],
    );
    assert.match(report.errors.join(' '), args[0] === 'check' ? /missing\.node/ : /better-sqlite3/);
  }
  assert.equal(existsSync(join(root, 'out.mjs')), false);
});

test('--strict overrides audit mode consistently for check and build', (t) => {
  const { root, add, run } = project(t);
  add('index.js', "import 'legacy'");
  add('node_modules/legacy/package.json', '{"name":"legacy","version":"1.0.0","main":"index.cjs"}');
  add('node_modules/legacy/index.cjs', 'module.exports = {}');
  add('phinbel.json', '{"mode":"audit","overrides":{"legacy":"./shim.cjs"}}');
  add('shim.cjs', "module.exports = require('bcrypt')");
  add('node_modules/bcrypt/package.json', '{"name":"bcrypt","version":"6.0.0","main":"index.cjs"}');
  add('node_modules/bcrypt/index.cjs', 'module.exports = {}');

  const audit = JSON.parse(run(0, 'check', '--json'));
  assert.deepEqual(
    audit.findings.map((row) => row.source),
    ['legacy'],
  );
  for (const args of [['check'], ['build', 'index.js', '-o', 'out.mjs']]) {
    const report = JSON.parse(run(1, ...args, '--strict', '--json'));
    assert.equal(report.mode, 'strict');
    assert.ok(
      report.findings.some((row) => row.source === 'bcrypt' && row.action === 'unsupported'),
    );
  }
  assert.equal(existsSync(join(root, 'out.mjs')), false);
});
