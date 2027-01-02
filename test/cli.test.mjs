import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, sep } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';

const cli = join(import.meta.dirname, '../dist/cli.js');
const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));

function project(t, parent = import.meta.dirname) {
  // Keep the app below the repository so its consumer resolves the actual
  // fast-crc32c package installed by the lockfile.
  const root = mkdtempSync(join(parent, 'cli-'));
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

test('build keeps compiled Wasm imports and writes one reusable asset beside the Worker', (t) => {
  const { root, add, run } = project(t);
  const bytes = Buffer.from('0061736d01000000', 'hex');
  add('module.wasm', bytes);
  add(
    'entry.js',
    `import compiled from './module.wasm';
    export default {async fetch(){
      const other=await import('./module.wasm');
      return new Response(String(compiled===other.default));
    }};`,
  );
  run(0, 'check', 'entry.js', '--strict');
  assert.equal(existsSync(join(root, '.phinbel-check')), false);
  run(0, 'build', 'entry.js', '--outfile', 'dist/worker.js', '--strict');
  const js = readFileSync(join(root, 'dist/worker.js'), 'utf8');
  const names = [...js.matchAll(/["'](\.\/module-[\w-]+\.wasm)["']/g)].map((m) => m[1]);
  assert.equal(names.length, 2);
  assert.equal(names[0], names[1]);
  assert.deepEqual(readFileSync(join(root, 'dist', names[0])), bytes);
});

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

test('strict check and build replace verified Zstandard prereleases before loading native code', async (t) => {
  // The missing main in alpha.0 must not fall through to the repository's
  // own installation of zstd during the host lookup.
  const { root, add, run } = project(t, tmpdir());
  const name = '@mongodb-js/zstd';
  const versions = [
    '2.0.0-alpha.0',
    '2.0.0-alpha.1',
    '2.0.0-alpha.2',
    '2.0.0-alpha.3',
    '3.0.0-alpha',
    '8.0.0-alpha',
  ];
  const imports = versions.map((version, index) => {
    const dir = version + '/node_modules/' + name;
    const main = index ? 'lib/index.js' : 'index.js';
    add(dir + '/package.json', JSON.stringify({ name, version, main }));
    add(
      dir + '/lib/index.js',
      'try { require("../build/Release/zstd.node") } catch { try { require("../build/Debug/zstd.node") } catch (e) { throw e } }',
    );
    add(version + '/index.cjs', "module.exports = require('@mongodb-js/zstd')");
    return 'import api' + index + " from './" + version + "/index.cjs'";
  });
  const values = versions.map((_, index) => 'api' + index).join(',');
  add(
    'worker.js',
    imports.join('\n') +
      `
    export default async () => Promise.all([${values}].map(async api =>
      (await api.decompress(await api.compress(Uint8Array.of(65)))).toString()))
  `,
  );
  const check = JSON.parse(run(0, 'check', 'worker.js', '--strict', '--json'));
  const build = JSON.parse(run(0, 'build', 'worker.js', '-o', 'out.mjs', '--strict', '--json'));
  for (const report of [check, build]) {
    const rows = report.findings.filter((row) => row.source === name);
    assert.deepEqual(rows.map((row) => row.version).sort(), versions);
    assert.ok(
      rows.every((row) => row.action === 'replace' && row.replacement.endsWith('mongodb-zstd.cjs')),
    );
  }
  assert.doesNotMatch(readFileSync(join(root, 'out.mjs'), 'utf8'), /zstd\.node/);
  const { default: roundTrip } = await import(pathToFileURL(join(root, 'out.mjs')));
  assert.deepEqual(
    await roundTrip(),
    versions.map(() => 'A'),
  );
});

test('strict mode restores missing historical XZ roots and keeps a repaired entry', async (t) => {
  const { root, add, run } = project(t, tmpdir());
  add(
    'worker.js',
    `
    import xz from 'consumer'
    export default () => xz.unxzSync(xz.xzSync('雪')).toString()
  `,
  );
  add('node_modules/consumer/index.js', "module.exports = require('node-liblzma')");
  const dir = 'node_modules/node-liblzma/';
  const manifest = { name: 'node-liblzma', version: '1.1.5', main: './lib/lzma.js' };
  add(dir + 'package.json', JSON.stringify(manifest));
  const args = ['worker.js', '--strict', '--json'];
  const check = JSON.parse(run(0, 'check', ...args));
  const build = JSON.parse(run(0, 'build', ...args, '-o', 'worker.mjs'));
  assert.deepEqual(check.findings, build.findings);
  const rows = build.findings.filter((row) => row.source === manifest.name);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].action, 'replace');
  assert.equal(rows[0].version, manifest.version);
  assert.match(rows[0].replacement, /legacy\.cjs$/);
  assert.equal(existsSync(join(root, dir, manifest.main)), false);
  const { default: roundTrip } = await import(pathToFileURL(join(root, 'worker.mjs')));
  assert.equal(roundTrip(), '雪');
  add(dir + manifest.main, 'module.exports = { xzSync: x => x, unxzSync: () => "repaired" }');
  const fixed = JSON.parse(run(0, 'build', ...args, '-o', 'fixed.mjs'));
  assert.ok(!fixed.findings.some((f) => f.source === manifest.name && f.action === 'replace'));
  assert.equal((await import(pathToFileURL(join(root, 'fixed.mjs')))).default(), 'repaired');
});

test('SFTP trails include the CommonJS caller and physical entry exactly once', (t) => {
  const { add, run } = project(t);
  add('consumer.cjs', "module.exports = require('ssh2-sftp-client')");
  for (const fail of [false, true]) {
    add(
      'worker.mjs',
      "export { default } from './consumer.cjs';" + (fail ? "import './missing.js'" : ''),
    );
    const { findings } = JSON.parse(run(fail ? 1 : 0, 'check', 'worker.mjs', '--strict', '--json'));
    const { trail } = findings.find((row) => row.source === 'ssh2-sftp-client');
    assert.equal(trail.length, 3);
    assert.deepEqual(trail.slice(0, 2), ['worker.mjs', 'consumer.cjs']);
    assert.match(trail[2].split(sep).join('/'), /\/ssh2-sftp-client\/src\/index\.js$/);
  }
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
    const builtins = findings.filter((row) => row.version === 'builtin');
    assert.ok(
      builtins.length &&
        builtins.every((row) => row.source === 'buffer' && row.action === 'replace'),
    );
    return findings.filter((row) => row.source !== 'safe-buffer' && row.version !== 'builtin');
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

test('a strict build includes unsupported files below the first rejected source transform', (t) => {
  const { root, add, run } = project(t);
  add('index.js', "import 'ssh2-streams'");
  add('phinbel.json', '{"nodeCompat":false}');
  const check = JSON.parse(run(1, 'check', '--strict', '--json'));
  const build = JSON.parse(run(1, 'build', 'index.js', '-o', 'out.mjs', '--strict', '--json'));
  const rejected = (report) =>
    report.findings
      .filter((row) => row.source === 'ssh2-streams' && row.action === 'unsupported')
      .map((row) => row.importer.split(sep).pop());
  assert.deepEqual(rejected(check), ['keyParser.js', 'node-fs-compat.js', 'sftp.js']);
  assert.deepEqual(rejected(build), rejected(check));
  const below = build.findings.find((row) => row.importer.endsWith('node-fs-compat.js'));
  assert.equal(below.trail[0], 'index.js');
  assert.ok(below.trail.at(-2).endsWith('sftp.js'));
  assert.match(build.errors.join(' '), /SSH needs/);
  assert.equal(existsSync(join(root, 'out.mjs')), false);
});

test('failed checks and strict builds agree on shared imports and the shortest trail', (t) => {
  const { root, add, run } = project(t);
  add('index.js', "import './z.js'; import './a.js'; import './long.js'");
  add('z.js', "import './shared.js'");
  add('a.js', "import './shared.js'");
  add('long.js', "import './a.js'");
  add('shared.js', "import 'better-sqlite3'");
  add('node_modules/better-sqlite3/package.json', '{"name":"better-sqlite3","main":"index.js"}');
  add('node_modules/better-sqlite3/index.js', "require('fast-crc32c'); require('./missing.node')");
  const check = JSON.parse(run(1, 'check', '--strict', '--json'));
  const build = JSON.parse(run(1, 'build', 'index.js', '-o', 'out.mjs', '--strict', '--json'));
  assert.deepEqual(build.findings, check.findings);
  assert.ok(check.findings.some((row) => row.source === 'fast-crc32c'));
  assert.deepEqual(check.findings.find((row) => row.source === 'better-sqlite3').trail, [
    'index.js',
    'a.js',
    'shared.js',
  ]);
  assert.deepEqual(build.warnings, []);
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

test('check and build reuse nodejs_compat from a local Wrangler project and honor an explicit choice', (t) => {
  const { root, add, run } = project(t);
  add(
    'wrangler.jsonc',
    `{
    // A Worker config shared by all deployments
    "compatibility_date":"2025-10-01",
    "compatibility_flags":["nodejs_compat",],
    "env":{"staging":{"name":"staging"}},
  }`,
  );
  add(
    'src/index.js',
    "export {ZipBuffer,gzipSync} from 'node:zlib'; export {compressGzip} from 'zlib/iter'; export {text} from 'node:stream/iter'",
  );
  const report = JSON.parse(run(0, 'check', '--json', '--strict'));
  assert.deepEqual(report.findings.map((f) => f.source).sort(), [
    'node:stream/iter',
    'node:zlib',
    'zlib/iter',
  ]);
  assert.ok(report.findings.every((f) => /native[^/\\]*\.js$/.test(f.replacement)));
  const bundle = () => {
    run(0, 'build', 'src/index.js', '-o', 'out.js', '--strict');
    return readFileSync(join(root, 'out.js'), 'utf8');
  };
  const native = bundle();
  assert.match(native, /from ["']node:zlib/);
  assert.doesNotMatch(native, /pako|brotli-lib|zstdify|readable-stream/);
  add('phinbel.json', '{"nodeCompat":false}');
  assert.doesNotMatch(bundle(), /from ["']node:/);
});

test('Wrangler inference needs one unambiguous local configuration', async (t) => {
  const { wranglerTarget } = await import('../dist/wrangler.js');
  for (const [file, data, expected] of [
    [
      'wrangler.toml',
      'compatibility_date = 2024-09-23\ncompatibility_flags = ["nodejs_compat"]',
      true,
    ],
    [
      'wrangler.json',
      '{"compatibility_date":"2025-06-01","compatibility_flags":["nodejs_compat"]}',
      true,
    ],
    ['wrangler.toml', 'compatibility_flags = ["nodejs_compat"]', false],
    ['wrangler.toml', 'compatibility_date = "2026-08-04"', true],
    [
      'wrangler.json',
      '{"compatibility_date":"2026-08-04","env":{"dev":{"compatibility_date":"2026-08-03"}}}',
      false,
    ],
    [
      'wrangler.json',
      '{"compatibility_date":"2026-08-04","env":{"dev":{"compatibility_flags":["no_nodejs_zlib"]}}}',
      false,
    ],
    [
      'wrangler.json',
      '{"compatibility_date":"bad-date","compatibility_flags":["nodejs_compat"]}',
      false,
    ],
    ['wrangler.json', '{"compatibility_flags":["nodejs_compat","nodejs_zlib"]}', true],
    [
      'wrangler.json',
      '{"compatibility_date":"2024-09-22","compatibility_flags":["nodejs_compat","nodejs_compat_v2"]}',
      false,
    ],
    [
      'wrangler.toml',
      'compatibility_date = "2025-01-01"\ncompatibility_flags = ["nodejs_compat"]\n[env.old]\ncompatibility_date = "2024-08-01"',
      false,
    ],
    [
      'wrangler.toml',
      'compatibility_date = "2025-01-01"\ncompatibility_flags = ["nodejs_compat"]\n[env.old]\ncompatibility_date = "2024-08-01"\ncompatibility_flags = ["nodejs_compat", "nodejs_zlib"]',
      true,
    ],
    ['wrangler.jsonc', '{/* nodejs_compat */ "compatibility_flags":[]}', false],
    ['wrangler.json', '{"compatibility_flags":["nodejs_compat"]', false],
    [
      'wrangler.toml',
      'compatibility_date = "2025-01-01"\ncompatibility_flags = ["nodejs_compat"]\n[env.dev]\ncompatibility_flags=[]',
      false,
    ],
  ]) {
    const { root, add } = project(t);
    add(file, data);
    assert.equal(wranglerTarget(root)?.zlib ?? false, expected);
    mkdirSync(join(root, 'app'));
    assert.equal(wranglerTarget(join(root, 'app')), undefined);
    add(file === 'wrangler.jsonc' ? 'wrangler.json' : 'wrangler.jsonc', '{}');
    assert.equal(wranglerTarget(root), undefined);
  }
});

test('CLI native zlib inference follows the effective codec flag on the selected workerd date', async (t) => {
  const { request } = await import('./workerd.mjs');
  const { add, run, root } = project(t);
  add(
    'worker.js',
    "import {gzipSync, gunzipSync} from 'node:zlib'; export default {fetch(){return new Response(gunzipSync(gzipSync('ok')))}}",
  );
  for (const [date, compatibility_flags, native] of [
    ['2024-09-22', ['nodejs_compat'], false],
    ['2024-09-23', ['nodejs_compat'], true],
    ['2024-09-22', ['nodejs_compat', 'nodejs_zlib'], true],
    ['2025-10-01', ['nodejs_compat', 'no_nodejs_zlib'], false],
    ['2025-10-01', ['nodejs_compat_v2'], true],
    ['2026-08-03', [], false],
    ['2026-08-04', [], true],
    ['2026-08-04', ['no_nodejs_compat'], true],
    ['2026-08-04', ['no_nodejs_compat', 'no_nodejs_compat_v2'], false],
  ]) {
    add('wrangler.json', JSON.stringify({ compatibility_date: date, compatibility_flags }));
    run(0, 'build', 'worker.js', '--strict', '-o', 'out.js');
    const output = readFileSync(join(root, 'out.js'), 'utf8');
    assert.equal(/from ["']node:zlib/.test(output), native);
    assert.deepEqual(await request(output, compatibility_flags, date), { status: 200, body: 'ok' });
  }
});

test('a Worker can use native Buffer and readline without native zlib or global process arguments', async (t) => {
  const { request } = await import('./workerd.mjs');
  const { add, run, root } = project(t);
  add(
    'worker.js',
    String.raw`
    import { Buffer } from 'node:buffer';
    import { createRequire } from 'node:module';
    import { parseArgs } from 'node:util';
    import { createInterface } from 'node:readline';
    export default { async fetch() {
      const load = createRequire('file:///tmp/worker.js');
      const bytes = Buffer.copyBytesFrom(new Uint8Array([97,10]));
      const lines = [];
      for await (const line of createInterface({input:[bytes]})) lines.push(line);
      return Response.json([Buffer.from === load('node:buffer').Buffer.from, parseArgs(), lines]);
    }};
  `,
  );
  for (const [date, flags] of [
    ['2024-09-22', ['nodejs_compat']],
    ['2025-10-01', ['nodejs_compat_v2']],
    ['2026-08-04', ['no_nodejs_zlib']],
  ]) {
    add('wrangler.json', JSON.stringify({ compatibility_date: date, compatibility_flags: flags }));
    run(0, 'build', 'worker.js', '--strict', '-o', 'out.js');
    const code = readFileSync(join(root, 'out.js'), 'utf8');
    assert.match(code, /from ["']node:buffer/);
    assert.match(code, /from ["']node:events/);
    assert.doesNotMatch(code, /phinbel-buffer|phinbel-events|node_modules\/events\//);
    const result = await request(code, flags, date);
    assert.equal(result.status, 200, result.body);
    assert.deepEqual(JSON.parse(result.body), [true, { values: {}, positionals: [] }, ['a']]);
  }
});

test('CLI respects independent filesystem flags, keeps optional loads and traces both fs entries', async (t) => {
  const { request } = await import('./workerd.mjs');
  const { root, add, run } = project(t);
  add('worker.js', "import worker from 'consumer'; export default worker");
  add('node_modules/consumer/package.json', '{"name":"consumer","main":"index.cjs"}');
  add(
    'node_modules/consumer/index.cjs',
    `
    module.exports = {async fetch(){
      try {
        const fs = require('fs');
        const p = await import('node:fs/promises');
        const {path,handle} = await p.mkstemp('/tmp/cli-');
        try {
          await handle.writeFile('worker');
          return new Response(fs.readFileSync(path,'utf8'));
        } finally {
          await handle.close();
          fs.unlinkSync(path);
        }
      } catch(e) {
        if(e.code !== 'MODULE_NOT_FOUND') throw e;
        return new Response('optional');
      }
    }};
  `,
  );
  for (const [date, flags, available] of [
    ['2025-09-14', ['nodejs_compat'], false],
    ['2025-10-01', [], false],
    ['2025-09-15', ['nodejs_compat'], true],
    ['2025-04-01', ['nodejs_compat', 'enable_nodejs_fs_module'], true],
    ['2025-10-01', ['nodejs_compat', 'disable_nodejs_fs_module'], false],
    ['2025-10-01', ['nodejs_compat_v2'], false],
    ['2026-08-04', [], true],
    ['2026-08-04', ['no_nodejs_compat'], false],
  ]) {
    add('wrangler.json', JSON.stringify({ compatibility_date: date, compatibility_flags: flags }));
    const report = JSON.parse(run(0, 'build', 'worker.js', '--strict', '-o', 'out.js', '--json'));
    assert.deepEqual(
      report.findings.map((f) => f.source).sort(),
      available ? ['fs', 'node:fs/promises'] : [],
    );
    for (const f of report.findings) assert.match(f.trail.at(-1), /index\.cjs$/);
    const code = readFileSync(join(root, 'out.js'), 'utf8');
    assert.equal(/from ["']node:fs/.test(code), available);
    const result = await request(code, flags, date);
    assert.equal(result.status, 200, result.body);
    assert.equal(result.body, available ? 'worker' : 'optional');
  }
  add(
    'wrangler.json',
    JSON.stringify({
      compatibility_date: '2025-10-01',
      compatibility_flags: ['nodejs_compat'],
      env: { legacy: { compatibility_date: '2025-09-14' } },
    }),
  );
  add('worker.js', "import {mkstemp} from 'node:fs/promises'; export default mkstemp");
  const report = JSON.parse(run(1, 'check', 'worker.js', '--strict', '--json'));
  assert.match(report.errors.join('\n'), /enable_nodejs_fs_module/);
});

test('Worker metadata without Wrangler gates the filesystem independently of Node modules', async (t) => {
  const { request } = await import('./workerd.mjs');
  const { root, add, run } = project(t);
  add(
    'worker.mjs',
    `import { readFileSync } from 'node:fs';
     import { mkstemp } from 'node:fs/promises';
     export default { async fetch() {
       const { path, handle } = await mkstemp('/tmp/metadata-');
       await handle.writeFile('ready');
       await handle.close();
       return new Response(readFileSync(path, 'utf8'));
     }}`,
  );
  add(
    'worker-configuration.d.ts',
    '// Runtime types generated with workerd@1.20261217.1 2025-10-01 nodejs_compat,disable_nodejs_fs_module\n',
  );
  for (const command of [['check'], ['build', '-o', 'out.js']]) {
    const [cmd, ...args] = command;
    const report = JSON.parse(run(1, cmd, 'worker.mjs', ...args, '--strict', '--json'));
    assert.match(report.errors.join('\n'), /enable_nodejs_fs_module/);
    assert.equal(existsSync(join(root, 'out.js')), false);
  }
  const flags = ['nodejs_compat', 'enable_nodejs_fs_module'];
  add(
    'cloudflare.config.ts',
    'export default ' +
      JSON.stringify({ worker: { compatibilityDate: '2025-04-01', compatibilityFlags: flags } }),
  );
  const report = JSON.parse(run(0, 'build', 'worker.mjs', '-o', 'out.js', '--strict', '--json'));
  assert.deepEqual(report.findings.map((f) => f.source).sort(), ['node:fs', 'node:fs/promises']);
  const output = readFileSync(join(root, 'out.js'), 'utf8');
  assert.deepEqual(await request(output, flags, '2025-04-01'), { status: 200, body: 'ready' });
});

test('Wrangler requirements reach strict check, build and source transforms', (t) => {
  const { root, add, run } = project(t);
  add('worker.mjs', "import 'fast-crc32c'; import 'ssh2'; import 'sse4_crc32'");
  for (const config of [
    { compatibility_date: '2025-10-01' },
    {
      compatibility_date: '2026-08-04',
      compatibility_flags: ['no_nodejs_compat', 'no_nodejs_compat_v2'],
    },
    { compatibility_date: '2026-08-04', env: { dev: { compatibility_date: '2026-08-03' } } },
  ]) {
    add('wrangler.json', JSON.stringify(config));
    for (const cmd of [['check'], ['build', '-o', 'out.js']]) {
      const report = JSON.parse(run(1, ...cmd, 'worker.mjs', '--strict', '--json'));
      for (const name of ['fast-crc32c', 'ssh2', 'sse4_crc32']) {
        assert.ok(
          report.findings.some((f) => f.source === name && f.action === 'unsupported'),
          name,
        );
      }
      assert.equal(existsSync(join(root, 'out.js')), false);
    }
  }
  add('worker.mjs', "import crc from 'fast-crc32c'; export default crc");
  add(
    'wrangler.json',
    JSON.stringify({
      compatibility_date: '2026-08-04',
      compatibility_flags: ['no_nodejs_compat_v2'],
    }),
  );
  assert.equal(
    JSON.parse(run(1, 'check', 'worker.mjs', '--strict', '--json')).findings[0].action,
    'unsupported',
  );
  add('phinbel.json', '{"nodeCompat":true}');
  assert.equal(
    JSON.parse(run(0, 'check', 'worker.mjs', '--strict', '--json')).findings[0].action,
    'replace',
  );
});

test('v1-only Workers keep node:stream without assuming a global Buffer', async (t) => {
  const { request } = await import('./workerd.mjs');
  const { root, add, run } = project(t);
  add(
    'worker.mjs',
    `
    import {calculate} from 'sse4_crc32'
    export default {fetch(){return Response.json([typeof globalThis.Buffer,calculate('123456789')])}}
  `,
  );
  for (const [date, flags] of [
    ['2024-09-22', ['nodejs_compat']],
    ['2026-08-04', ['no_nodejs_compat_v2']],
  ]) {
    add('wrangler.json', JSON.stringify({ compatibility_date: date, compatibility_flags: flags }));
    run(0, 'build', 'worker.mjs', '--strict', '-o', 'out.js');
    const result = await request(readFileSync(join(root, 'out.js'), 'utf8'), flags, date);
    assert.deepEqual(result, { status: 200, body: JSON.stringify(['undefined', 0xe3069283]) });
  }
});

test('portable Buffer codecs match Node across adapter boundaries', async (t) => {
  const { request } = await import('./workerd.mjs');
  const { root, add, run } = project(t);
  add('wrangler.json', '{"compatibility_date":"2025-10-01"}');
  add(
    'worker.mjs',
    String.raw`
    import {Buffer as Portable} from 'node:buffer'
    import {Buffer as Safe} from 'safe-buffer'
    import {Buffer as Safer} from 'safer-buffer'
    import bufferFrom from 'buffer-from'
    import url from 'base64url'
    import {fromString} from '@smithy/util-buffer-from'
    export default {fetch() {
      const values = [Portable, Safe, Safer].map(B => {
        const out = B.alloc(5)
        const n = out.write('☕', 1, 2, 'utf8')
        const count = out.write('-_8', 1, 2, 'BASE64URL')
        return [
          B.isEncoding('BASE64URL'), B.byteLength('-_8', 'Base64URL'),
          B.from('-_8', 'BASE64URL').toString('hex'), B.from([251,255]).toString('base64url'),
          n, count, out.toString('base64url', 1, 3),
          B.from([226,152]).toString(), B.from([240,159,146]).toString(),
          B.from('\ufeff☕').toString(), B.from('\ud800\ud800').toString('hex')
        ]
      })
      return Response.json([
        values, bufferFrom('-_8','BASE64URL').toString('base64url'),
        fromString('-_8','BASE64URL').toString('hex'),url('\ud800\ud800'),typeof globalThis.Buffer
      ])
    }}
 `,
  );
  run(0, 'build', 'worker.mjs', '--strict', '-o', 'out.js');
  const out = await request(readFileSync(join(root, 'out.js'), 'utf8'), []);
  assert.equal(out.status, 200, out.body);
  assert.deepEqual(JSON.parse(out.body), [
    Array(3).fill([true, 2, 'fbff', '-_8', 0, 2, '-_8', '�', '�', '\ufeff☕', 'efbfbdefbfbd']),
    '-_8',
    'fbff',
    '77-977-9',
    'undefined',
  ]);
});

test('check and build infer a Cloudflare Worker without a Wrangler file or evaluating project code', async (t) => {
  const { request } = await import('./workerd.mjs');
  const { root, add, run } = project(t);
  add(
    'index.ts',
    `
    import crc from 'fast-crc32c';
    import {gzipSync, gunzipSync} from 'node:zlib';
    export default {fetch(){return Response.json([crc.calculate('123456789'),gunzipSync(gzipSync('ok')).toString()])}}
  `,
  );
  const build = (allowed, native) => {
    const args = ['--strict', '--json'];
    const check = JSON.parse(run(allowed ? 0 : 1, 'check', ...args));
    const result = JSON.parse(
      run(allowed ? 0 : 1, 'build', 'index.ts', '-o', 'worker.mjs', ...args),
    );
    for (const { findings } of [check, result]) {
      assert.equal(
        findings.find((f) => f.source === 'fast-crc32c').action,
        allowed ? 'replace' : 'unsupported',
      );
      assert.equal(
        findings.some((f) => f.source === 'node:zlib' && f.replacement.endsWith('native.js')),
        native,
      );
    }
    assert.equal(existsSync(join(root, 'worker.mjs')), allowed);
    assert.equal(existsSync(join(root, 'ran')), false);
    if (allowed) return readFileSync(join(root, 'worker.mjs'), 'utf8');
  };
  add(
    'cloudflare.config.ts',
    `
    import {defineConfig} from 'cf/config';
    import * as entrypoint from './index.ts' with { type: 'cf-worker' };
    import {writeFileSync} from 'node:fs';
    writeFileSync('ran','do not run');
    export default defineConfig(({mode}) => ({
      worker: {
        name: mode === 'production' ? 'app' : 'test',
        entrypoint,
        compatibilityDate: '2025-10-01',
      }
    }));
  `,
  );
  build(false, false);
  for (const flags of [['nodejs_compat'], ['nodejs_compat', 'no_nodejs_zlib']]) {
    add(
      'cloudflare.config.ts',
      'export default ' +
        JSON.stringify({ worker: { compatibilityDate: '2025-10-01', compatibilityFlags: flags } }),
    );
    const code = build(true, flags.length === 1);
    assert.deepEqual(await request(code, flags), { status: 200, body: '[3808858755,"ok"]' });
  }
});

test('Worker inference uses generated types and direct Wrangler commands only in the project directory', async (t) => {
  const { root, add } = project(t);
  const { workerTarget } = await import('../dist/wrangler.js');
  const header = (date, flags = '') =>
    '// Runtime types generated with workerd@1.20261217.1 ' + date + flags + '\n';
  add(
    'worker-configuration.d.ts',
    '// Generated by Wrangler\n' + header('2025-10-01', ' nodejs_compat,no_nodejs_zlib'),
  );
  assert.deepEqual(workerTarget(root), {
    nodeCompat: true,
    globalBuffer: true,
    fs: true,
    zlib: false,
  });
  add('.cloudflare/types/index.d.ts', header('2026-08-04', ' no_nodejs_compat_v2'));
  assert.deepEqual(workerTarget(root), {
    nodeCompat: true,
    globalBuffer: false,
    fs: true,
    zlib: false,
  });
  assert.equal(workerTarget(join(root, 'src')), undefined);
  add(
    'package.json',
    JSON.stringify({
      scripts: {
        deploy:
          'wrangler deploy --compatibility-date=2025-10-01 --compatibility-flags nodejs_compat',
      },
    }),
  );
  assert.deepEqual(workerTarget(root), {
    nodeCompat: true,
    globalBuffer: true,
    fs: true,
    zlib: true,
  });
  add(
    'package.json',
    JSON.stringify({
      scripts: {
        dev: 'wrangler dev --compatibility-date 2025-10-01',
        deploy: 'wrangler deploy --compatibility-date=2026-08-04',
      },
    }),
  );
  assert.deepEqual(workerTarget(root), {
    nodeCompat: false,
    globalBuffer: false,
    fs: false,
    zlib: false,
  });
  add('cloudflare.config.ts', "export default {worker:{compatibilityDate:'2026-08-04'}}");
  assert.deepEqual(workerTarget(root), {
    nodeCompat: true,
    globalBuffer: true,
    fs: true,
    zlib: true,
  });
  add('wrangler.toml', 'compatibility_date = 2025-01-01');
  assert.deepEqual(workerTarget(root), {
    nodeCompat: false,
    globalBuffer: false,
    fs: false,
    zlib: false,
  });
  add('wrangler.jsonc', '{}');
  assert.equal(workerTarget(root), undefined);
});

test('flags without a date only establish date-independent Worker capabilities', async (t) => {
  const { root, add, run } = project(t);
  const { workerTarget } = await import('../dist/wrangler.js');
  const script = (flags) =>
    add(
      'package.json',
      JSON.stringify({ scripts: { deploy: 'wrangler deploy --compatibility-flags ' + flags } }),
    );
  add(
    'worker-configuration.d.ts',
    '// Runtime types generated with workerd@1.20261217.1 2026-08-04\n',
  );
  script('nodejs_compat');
  add(
    'index.mjs',
    "import crc from 'fast-crc32c'; export default crc.calculate('123456789'); export {basename} from 'node:path'",
  );
  for (const command of [['check'], ['build', 'index.mjs', '-o', 'worker.mjs']]) {
    const report = JSON.parse(run(0, ...command, '--strict', '--json'));
    assert.equal(report.warnings.length, 1);
    assert.match(report.warnings[0], /fast-crc32c.*global Buffer/);
    assert.doesNotMatch(report.warnings[0], /node:path/);
  }
  assert.deepEqual(workerTarget(root), {
    nodeCompat: true,
    globalBuffer: undefined,
    fs: undefined,
    zlib: undefined,
  });
  script('nodejs_compat_v2 nodejs_zlib enable_nodejs_fs_module');
  assert.deepEqual(workerTarget(root), {
    nodeCompat: true,
    globalBuffer: true,
    fs: true,
    zlib: true,
  });
  assert.deepEqual(JSON.parse(run(0, 'check', '--strict', '--json')).warnings, []);
  script('nodejs_compat no_nodejs_compat_v2');
  assert.match(run(1, 'check', '--strict', '--json'), /needs global Buffer/);
});

test('unrelated flags without a date do not imply a plain Worker or reuse stale types', (t) => {
  const { add, run } = project(t);
  add(
    'worker-configuration.d.ts',
    '// Runtime types generated with workerd@1.20261217.1 2026-08-04\n',
  );
  add('index.mjs', "import 'fast-crc32c'; export {basename} from 'node:path'");
  add(
    'package.json',
    JSON.stringify({ scripts: { dev: 'wrangler dev --compatibility-flags nodejs_als' } }),
  );
  function assertUnverified() {
    const report = JSON.parse(run(0, 'check', '--strict', '--json'));
    assert.match(report.warnings.join(' '), /fast-crc32c.*global Buffer/);
    assert.match(report.warnings.join(' '), /node:path/);
  }
  assertUnverified();
  add('wrangler.toml', 'compatibility_flags = ["nodejs_als"]');
  assertUnverified();
});

test('a known missing Worker capability takes priority over uncertainty in either script order', async (t) => {
  const { root, add } = project(t);
  const { workerTarget } = await import('../dist/wrangler.js');
  const dev = 'wrangler dev --compatibility-flags nodejs_compat';
  for (const [date, expected] of [
    ['2024-09-22', false],
    ['2026-08-04', undefined],
  ]) {
    const deploy =
      'wrangler deploy --compatibility-date ' + date + ' --compatibility-flags nodejs_compat';
    for (const scripts of [
      { dev, deploy },
      { deploy, dev },
    ]) {
      add('package.json', JSON.stringify({ scripts }));
      assert.deepEqual(workerTarget(root), {
        nodeCompat: true,
        globalBuffer: expected,
        fs: expected,
        zlib: expected,
      });
    }
  }
});

test('Worker inference rejects ambiguous data and never guesses from Node dependencies or comments', async (t) => {
  const { root, add } = project(t);
  const { workerTarget } = await import('../dist/wrangler.js');
  for (const deploy of [
    'echo wrangler deploy --compatibility-date=2026-12-01',
    'wrangler deploy --config another.toml --compatibility-date=2026-12-01',
    'wrangler deploy --compatibility-date=$DATE',
    'wrangler deploy --compatibility-date 2026-02-31',
    'wrangler deploy --compatibility-date 2026-12-01 && echo ok',
  ]) {
    add(
      'package.json',
      JSON.stringify({
        scripts: { deploy },
        engines: { node: '>=24' },
        devDependencies: { '@types/node': '24', wrangler: '4' },
      }),
    );
    assert.equal(workerTarget(root), undefined, deploy);
  }
  add(
    'worker-configuration.d.ts',
    '// Runtime types generated with workerd@1.20261217.1 2026-12-01\n',
  );
  for (const contents of [
    "export default {} // compatibilityDate: '2026-12-01'",
    'export default {worker:{compatibilityDate:process.env.DATE}}',
    "export default {worker:{compatibilityDate:'2025-10-01',compatibilityFlags:env.flags}}",
    "export default {worker:{compatibilityDate:'2025-10-01',...override}}",
    "export default {worker:{compatibilityDate:'2025-10-01'},...config}",
    "export default {worker:{compatibilityDate:'2025-10-01',[key]:[]}}",
    "export default {worker:{compatibilityDate:'2026-02-31'}}",
    "export default {worker:{compatibilityDate:'2025-10-01',compatibilityFlags:['nodejs_compat',null]}}",
    "export default factory({worker:{compatibilityDate:'2026-12-01'}})",
    'export default {worker:',
  ]) {
    add('cloudflare.config.ts', contents);
    assert.equal(workerTarget(root), undefined, contents);
  }
});

test('generated Worker metadata reaches strict source transforms and explicit nodeCompat wins', (t) => {
  const { add, run } = project(t);
  add('index.mjs', "import 'ssh2'; import 'fast-crc32c'; import 'sse4_crc32'");
  add(
    'worker-configuration.d.ts',
    '// Runtime types generated with workerd@1.20261217.1 2026-08-04 no_nodejs_compat_v2\n',
  );
  const unsupported = (status) =>
    new Set(
      JSON.parse(run(status, 'check', '--json', '--strict'))
        .findings.filter((f) => f.action === 'unsupported')
        .map((f) => f.source),
    );
  assert.deepEqual(unsupported(1), new Set(['ssh2', 'fast-crc32c']));
  add('phinbel.json', '{"nodeCompat":true}');
  assert.equal(unsupported(0).size, 0);
  add('phinbel.json', '{"nodeCompat":false}');
  assert.deepEqual(unsupported(1), new Set(['ssh2', 'fast-crc32c', 'sse4_crc32']));
});

test('a completely unknown target reports unverified requirements and stays quiet for portable packages', (t) => {
  const { add, run } = project(t);
  add('index.mjs', "import 'fast-crc32c'; import 'safe-buffer'");
  const check = () => JSON.parse(run(0, 'check', '--strict', '--json'));
  assert.match(check().warnings.join(' '), /fast-crc32c.*Buffer.*nodeCompat/);
  add('index.mjs', "import 'safe-buffer'");
  assert.deepEqual(check().warnings, []);
  add('index.mjs', "import 'fast-crc32c'");
  add('phinbel.json', '{"nodeCompat":true}');
  assert.deepEqual(check().warnings, []);
});

test('cloudflare.config.ts supports cf/config helpers and static Worker factories', async (t) => {
  const { workerTarget } = await import('../dist/wrangler.js');
  const { root, add } = project(t);
  const settings =
    "compatibilityDate:'2025-10-01',compatibilityFlags:['nodejs_compat','no_nodejs_zlib']";
  for (const code of [
    `import {defineWorker,defineConfig} from 'cf/config';
     import * as entrypoint from './src/index.ts' with {type:'cf-worker'};
     export const api = defineWorker({name:'api',entrypoint,${settings}});
     export default defineConfig({worker:api})`,
    `import {defineConfig as project, defineWorker as app} from 'cf/config';
     export default project({worker:app(({mode})=>({name:mode,${settings}}))})`,
    `import * as cf from 'cf/config';
     export default cf.defineConfig({worker: async (ctx)=>{return {name:ctx.mode,${settings}}}})`,
    `export default function config(){
       const worker = {${settings}} as const;
       return {worker};
     }`,
    `const date = '2025-10-01';
     const flags = ['nodejs_compat'] as const;
     const worker = {name:date,compatibilityDate:date,compatibilityFlags:[...flags,'no_nodejs_zlib']};
     const config = {worker} satisfies CloudflareConfig;
     export {config as default}`,
    `const defaults={compatibilityDate:'2025-10-01'};export default {worker:{...defaults,compatibilityFlags:['nodejs_compat','no_nodejs_zlib']}}`,
  ]) {
    add('cloudflare.config.ts', code);
    assert.deepEqual(
      workerTarget(root),
      { nodeCompat: true, globalBuffer: true, fs: true, zlib: false },
      code,
    );
  }
});

test('static Worker inference leaves mutations, untrusted helpers and mode-dependent settings unknown', async (t) => {
  const { workerTarget } = await import('../dist/wrangler.js');
  const { root, add } = project(t);
  for (const code of [
    "const worker={compatibilityDate:'2025-01-01'};worker.compatibilityFlags=['nodejs_compat'];export default {worker}",
    "const flags=['nodejs_compat'];flags.pop();export default {worker:{compatibilityDate:'2025-01-01',compatibilityFlags:flags}}",
    "import {defineConfig} from './custom';export default defineConfig({worker:{compatibilityDate:'2025-01-01'}})",
    "export default ({mode})=>({worker:{compatibilityDate:'2025-01-01',compatibilityFlags:mode==='dev'?[]:['nodejs_compat']}})",
    "export default {worker:()=>{if(mode)return {compatibilityDate:'2026-12-01'};return {compatibilityDate:'2025-01-01'}}}",
    "export default {worker:()=>({compatibilityDate:'2025-01-01',compatibilityFlags:[...getFlags()]})}",
    "const other={compatibilityDate:'2025-01-01'};export default {worker:{...other,compatibilityDate:'2026-12-01'}}",
    "const worker={compatibilityDate:'2025-01-01'};export default {worker:{...settings(),...worker}}",
  ]) {
    add('cloudflare.config.ts', code);
    assert.equal(workerTarget(root), undefined, code);
  }
});

test('only unresolved runtime requirements produce compatibility diagnostics', (t) => {
  const { add, run } = project(t);
  const check = () => JSON.parse(run(0, 'check', '--strict', '--json'));
  add('index.mjs', "export {basename} from 'node:path'");
  const warnings = check().warnings;
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /node:path.*nodeCompat/);
  add('index.mjs', "export {Buffer} from 'node:buffer'");
  assert.deepEqual(check().warnings, []);
  add('index.mjs', "export {basename} from 'node:path'");
  add(
    'package.json',
    JSON.stringify({
      scripts: {
        deploy:
          "pnpm exec wrangler deploy --compatibility-date '2025-10-01' --compatibility-flags=nodejs_compat",
      },
    }),
  );
  assert.deepEqual(check().warnings, []);
  add(
    'worker-configuration.d.ts',
    '// Runtime types generated with workerd@1.20261217.1 2026-12-01\n',
  );
  add(
    'package.json',
    JSON.stringify({ scripts: { deploy: 'wrangler deploy --compatibility-date=$DEPLOY_DATE' } }),
  );
  assert.match(check().warnings.join(' '), /node:path.*nodeCompat/);
});
