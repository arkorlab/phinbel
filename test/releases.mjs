// Opt-in registry check. pnpm test uses the lockfile and stays offline.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { createRequire, findPackageJSON } from 'node:module';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';

import { spawnSync } from 'cross-spawn';
import { transform } from 'esbuild';
import { createResolver, rules, sourceRules } from 'phinbel/core';
import { extract } from 'tar';

import { commonJSNames } from '../dist/commonjs.js';
import { packageRules } from '../dist/package-source.js';
import { wasmModules } from './worker-build.mjs';
import { request } from './workerd.mjs';
import './server-entries.test.mjs';
import './server-packages.test.mjs';
import './metrics.test.mjs';
import './template-packages.test.mjs';
import './worker-rendering.test.mjs';
import './tokenization.test.mjs';
import './documents.test.mjs';
import './pdf-operations.test.mjs';
import './build-tools.test.mjs';
import './local-builds.test.mjs';
import './registration.test.mjs';
import './git.test.mjs';
import './media.test.mjs';
import './ml.test.mjs';
import './commands.test.mjs';
import './callbacks.test.mjs';
import './flock.test.mjs';
import './grpc.test.mjs';
import './worker-limits.test.mjs';
import './ocr.test.mjs';
import './analytics.test.mjs';
import './archives.test.mjs';
import './syntax.test.mjs';
import './worker-files.test.mjs';
import './watch.test.mjs';
import './level.test.mjs';
import './esbuild.test.mjs';
import './typescript-api.test.mjs';
import './tasks.test.mjs';
import './thread-stream.test.mjs';
import './napi.test.mjs';
import './graphics.test.mjs';
import './compilers.test.mjs';
import './jieba.test.mjs';
import './vite-utilities.test.mjs';

const run = promisify(execFile);

// pnpm pack builds a workspace package. Use npm's registry client to
// download the requested published archives, even from a pnpm run script.
function pack(root, name, versions) {
  const result = spawnSync(
    'npm',
    ['pack', '--ignore-scripts', '--json', ...versions.map((version) => name + '@' + version)],
    { cwd: root, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 },
  );
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}

async function unpack(root, dir, name, { version, filename }) {
  await mkdir(dir, { recursive: true });
  await extract({
    cwd: dir,
    file: join(root, filename),
    strip: 1,
    filter: (path, entry) => {
      if (entry.type !== 'File') return false;
      // Include the static assets read by source transforms. Leave unrelated
      // prebuilds, large Wasm variants and source maps in their archives.
      if (
        /\.(?:[cm]?js|json|txt|utf8|bpe|svg|ttf|pfb|bcmap|afm|icc|styl|ts-jest-digest|d\.ts)$/.test(
          path,
        )
      )
        return true;
      switch (name) {
        case '@electric-sql/pglite':
          return /\/dist\/(?:pglite\.data|(?:initdb|pglite)\.wasm)$/.test(path);
        case 'html-docx-js':
          return /\/build\/assets\/[^/]+\.(?:xml|rels)$/.test(path);
        case 'kuromojin':
          return /\/dict\/(?:kuromojin\.dict|NOTICE\.md)$/.test(path);
        case '@mapbox/mbtiles':
          return path.endsWith('/lib/schema.sql');
        case 'swagger-typescript-api':
          return /\.(?:ejs|eta)$/.test(path);
        case 'swagger-ui-dist':
          return /(?:\.(?:css|html|png)|\/(?:NOTICE|LICENSE))$/.test(path);
        default:
          return false;
      }
    },
  });
  const manifest = JSON.parse(await readFile(join(dir, 'package.json'), 'utf8'));
  assert.equal(manifest.name, name);
  assert.equal(manifest.version, version);
  return manifest;
}

// pnpm keeps dependencies private. Link the lockfile versions from their
// actual consumers and unpack the dependencies used only by historical releases.
async function dependencies(root, historical, installed) {
  const modules = join(root, 'node_modules');
  const require = createRequire(import.meta.url);
  for (const [name, version] of Object.entries(historical)) {
    const [archive] = pack(root, name, [version]);
    await unpack(root, join(modules, name), name, archive);
  }
  for (const [consumer, names] of Object.entries(installed)) {
    for (const name of names) {
      const dir = dirname(findPackageJSON(name, require.resolve(consumer)));
      await symlink(dir, join(modules, name), 'junction');
    }
  }
}

function entryFiles(pkg) {
  function targets(value) {
    if (typeof value === 'string') return [value];
    return Object.values(value ?? {}).flatMap(targets);
  }
  const roots = [
    pkg.main ?? 'index.js',
    pkg.module,
    ...targets(pkg.exports?.['.'] ?? pkg.exports),
  ].filter(Boolean);
  const files = [
    ...roots,
    // A browser mapping can target the ESM root independently of main.
    ...roots.flatMap((file) => {
      const path = file.replace(/^\.\//, '');
      return [pkg.browser?.[path], pkg.browser?.['./' + path]];
    }),
    typeof pkg.browser === 'string' && pkg.browser,
  ];
  return files.filter(Boolean).flatMap((file) => {
    const path = file.replace(/^\.\//, '');
    return [path, path + '.js'];
  });
}

function describe(name, version, entry) {
  const names = commonJSNames(name, version, entry.replace(/^\.\//, ''));
  return JSON.stringify({ name, version, entry, names });
}

// These archives include the implementation but Node cannot resolve the
// public root. Check the published failure as well as Phinbel's recovery.
const brokenRoots = new Map([
  ['@mongodb-js/zstd@2.0.0-alpha.0', ['MODULE_NOT_FOUND', 'lib/index.js']],
  ['bigint-buffer@0.1.1', ['MODULE_NOT_FOUND', 'build/src/index.js']],
  ['nanoid@3.1.14', ['ERR_INVALID_PACKAGE_CONFIG', 'index.browser.js']],
]);

test('every published version and entry has a working replacement', async (t) => {
  const root = await mkdtemp(join(import.meta.dirname, 'worker-releases-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const resolver = createResolver({ mode: 'strict' });
  await dependencies(
    root,
    { inherits: '2.0.4', 'safe-buffer': '5.2.1' },
    { keccak: ['readable-stream'], ulidx: ['layerr'] },
  );
  // ulidx moved to layerr 3 in 2.4. Keep the older releases on their own major.
  const legacy = join(root, 'ulidx-legacy');
  await mkdir(legacy);
  await dependencies(legacy, { layerr: '2.0.1' }, {});
  const calls = [];
  const web = [];
  let serverFiles = 0;
  for (const [name, rows] of Map.groupBy(rules, (rule) => rule.name)) {
    const versions = Map.groupBy(rows, (rule) => rule.version);
    const archives = pack(root, name, [...versions.keys()]);
    assert.equal(archives.length, versions.size);
    for (const { version, filename } of archives) {
      const parent = name === 'ulidx' && !version.startsWith('2.4.') ? legacy : root;
      const dir = join(parent, version, 'node_modules', name);
      const manifest = await unpack(root, dir, name, { version, filename });
      // A file can exist even when the package's exports map is invalid.
      // Resolve the real bare import before checking the other host conditions.
      const consumer = join(parent, version, 'consumer.cjs');
      const require = createRequire(consumer);
      const broken = brokenRoots.get(name + '@' + version);
      if (broken) {
        const [code, path] = broken;
        assert.throws(() => require.resolve(name), { code });
        const target = resolver.resolveEntry(join(dir, path));
        assert.ok(target, path);
        for (const kind of ['import', 'require'])
          assert.equal(resolver.resolve(name, consumer, null, kind), target);
      } else {
        const main = require.resolve(name);
        assert.ok(
          versions
            .get(version)
            .some(
              (rule) =>
                join(dir, rule.entry) === main ||
                (rule.preferNode && join(dir, rule.replacement) === main),
            ),
          main,
        );
      }
      for (const rule of versions.get(version)) {
        const file = join(dir, rule.entry);
        const id = name + '@' + version + '/' + rule.entry;
        assert.ok(entryFiles(manifest).includes(rule.entry) || rule.entry === broken?.[1], id);
        assert.ok((await stat(file)).isFile(), id);
        const target = resolver.resolveEntry(file);
        assert.ok(target, id);
        if (rule.preferNode) {
          // Browser and Node entries share a package. Check its published
          // target here. The lockfile tests bundle these packages with
          // their own full dependency graphs through bare imports.
          assert.equal(target, join(dir, rule.replacement));
          await transform(await readFile(target, 'utf8'), { sourcefile: target, loader: 'js' });
          serverFiles++;
          continue;
        }
        // Pass the selected files through the real CLI, including format
        // variants that one set of bundler conditions cannot select together.
        const info = describe(name, version, rule.entry);
        const call = '[' + info + ', require(' + JSON.stringify(target) + ')]';
        calls.push(call);
        if (!rule.needsBuffer && !rule.needsStream) web.push(call);
      }
    }
    t.diagnostic(name + ' — ' + versions.size + (versions.size === 1 ? ' release' : ' releases'));
  }
  assert.equal(calls.length + serverFiles, rules.length);
  await verify(root, calls, true);
  await verify(root, web, false);
  t.diagnostic(calls.length + ' entries with nodejs_compat, ' + web.length + ' without');
});

async function verify(root, calls, nodeCompat) {
  await writeFile(join(root, 'phinbel.json'), JSON.stringify({ nodeCompat }));
  await writeFile(
    join(root, 'worker.mjs'),
    "import {worker} from '../release-worker.mjs'\nexport default worker([\n" +
      calls.join(',\n') +
      '\n])',
  );
  await run(
    process.execPath,
    [
      join(import.meta.dirname, '../dist/cli.js'),
      'build',
      'worker.mjs',
      '-o',
      'out.mjs',
      '--strict',
    ],
    { cwd: root },
  );
  const result = await request(
    await readFile(join(root, 'out.mjs'), 'utf8'),
    nodeCompat ? ['nodejs_compat'] : [],
    undefined,
    await wasmModules(root),
  );
  assert.deepEqual(result, { status: 200, body: String(calls.length) });
}

test('the published files with source rules can be bundled and used in workerd', async (t) => {
  const root = await mkdtemp(join(import.meta.dirname, 'worker-source-releases-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const resolver = createResolver({ mode: 'strict' });
  await dependencies(
    root,
    {
      jsbn: '1.1.0',
      semver: '5.7.2',
      'readable-stream': '1.0.27-1',
      string_decoder: '0.10.31',
      isarray: '0.0.1',
      inherits: '2.0.4',
      'core-util-is': '1.0.3',
      'crypto-js': '4.2.0',
    },
    {
      'ssh2-streams': ['asn1', 'bcrypt-pbkdf', 'streamsearch'],
      'ssh2-sftp-client': ['concat-stream'],
      '@upstash/qstash': ['jose', 'neverthrow', 'uncrypto'],
    },
  );
  const node = [];
  const web = [];
  let files = 0;
  for (const [name, rows] of Map.groupBy(sourceRules, (rule) => rule.name)) {
    const versions = new Set(rows.flatMap((rule) => rule.versions));
    const archives = pack(root, name, [...versions]);
    assert.equal(archives.length, versions.size);
    for (const archive of archives) {
      const { version } = archive;
      assert.ok(versions.has(version));
      // ssh2 0.4 through 0.8 each use a different ssh2-streams minor.
      // Nest each fixture under the corresponding published stream package.
      const streams = ['0.0.23', '0.1.20', '0.2.1', '0.3.3', '0.4.10'];
      const dep =
        name === 'ssh2' && version.startsWith('0.') && streams[Number(version.split('.')[1]) - 4];
      const parent = dep ? join(root, 'ssh2-streams@' + dep) : root;
      const dir = join(parent, name + '@' + version, 'node_modules', name);
      const manifest = await unpack(root, dir, name, archive);
      for (const row of rows.filter((rule) => rule.versions.includes(version))) {
        if (row.missingReplacement) {
          // These tarballs omit their generated JS. Exercise the actual bare
          // request from each package's consumer, including plain Workers.
          assert.deepEqual(row.entries, [manifest.main.slice(2)]);
          await assert.rejects(stat(join(dir, manifest.main)), { code: 'ENOENT' });
          const caller = join(parent, name + '@' + version, 'caller.cjs');
          await writeFile(caller, 'module.exports = require(' + JSON.stringify(name) + ')');
          assert.throws(() => createRequire(caller).resolve(name), { code: 'MODULE_NOT_FOUND' });
          for (const kind of ['import', 'require']) {
            assert.equal(
              resolver.resolve(name, caller, null, kind),
              join(import.meta.dirname, '../dist', row.missingReplacement),
            );
          }
          const info = describe(name, version, manifest.main);
          const call = '[' + info + ',require(' + JSON.stringify(caller) + ')]';
          node.push(call);
          web.push(call);
          continue;
        }
        // Some integrations patch private compiler or resource-loading files,
        // not an independently importable root. Check those exact published
        // files here. The Worker tests run the public APIs with dependencies.
        const internal = row.compiler || packageRules.includes(row);
        for (const entry of row.entries) {
          const file = join(dir, entry);
          const result = resolver.transform(file, await readFile(file, 'utf8'));
          assert.ok(result, file);
          assert.equal(resolver.transform(file, result), undefined, file);
          if (internal) {
            await transform(result, { sourcefile: file, loader: 'js' });
            if (row.compiler) assert.match(result, /adapters\/generated\.js/, file);
            files++;
            continue;
          }
          assert.doesNotMatch(
            result,
            /node-gyp-build|sshcrypto\.node|cpu-features'|\.node['"]|child_process'|new Function\(|\bimport\(|\bWebAssembly\b|__dirname|fs\.readFileSync\(fileURLToPath/,
            file,
          );
          if (name === '@upstash/qstash')
            assert.equal(result.match(/QStash needs/g)?.length, 5, file);
          files++;
        }
        if (internal) continue;
        let entries = [manifest.main];
        if (name === '@napi-rs/lzma' || name === 'snappy') {
          entries = [...row.entries];
          const published = entryFiles({ ...manifest, exports: Object.values(manifest.exports) });
          for (const entry of entries) assert.ok(published.includes(entry), join(dir, entry));
        } else if (name === 'node-liblzma' && !row.needsNode)
          entries = ['lib/lzma.browser.js', 'lib/lzma.inline.js', 'lib/wasm/index.js'];
        else if (name === '@upstash/qstash') entries.push(manifest.module);
        else if (!row.needsNode) {
          // The portable Buffer and Web Crypto edits apply to public roots.
          // Exercise every ESM and CommonJS variant, even without a main field.
          entries = [...row.entries];
          for (const entry of entries)
            assert.ok(entryFiles(manifest).includes(entry), join(dir, entry));
        }
        if (name === 'ssh2' && row.entries.includes('lib/protocol/zlib.js'))
          entries.push('lib/protocol/zlib.js');
        for (const entry of entries) {
          const info = describe(name, version, entry);
          const id = JSON.stringify(join(dir, entry));
          (row.needsNode ? node : web).push('[' + info + ',require(' + id + ')]');
        }
      }
    }
    t.diagnostic(name + ' — ' + versions.size + (versions.size === 1 ? ' release' : ' releases'));
  }
  // Bound the number of entire copies of ssh2 or the SDK in any one Worker.
  for (const group of [node, web]) {
    for (let i = 0; i < group.length; i += 12)
      await verify(root, group.slice(i, i + 12), group === node);
  }
  t.diagnostic(
    files + ' files, ' + node.length + ' entries with nodejs_compat, ' + web.length + ' without',
  );
});
