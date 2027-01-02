import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import test from 'node:test';

import { poly1305 } from '@noble/ciphers/_poly1305.js';
import { createResolver } from 'phinbel/core';

import { build } from './worker-build.mjs';
import { request } from './workerd.mjs';

const require = createRequire(import.meta.url);

test('CLI preserves the SFTP constructor across require and both ESM imports', async (t) => {
  const { code, findings } = await build(
    t,
    `
    import Client from 'ssh2-sftp-client'
    const Required = require('ssh2-sftp-client')
    export default { async fetch() {
      const ns = await import('ssh2-sftp-client')
      return Response.json([
        new Required().version, Required === Client, Required === ns.default,
        Required === ns['module.exports']
      ])
    } }
  `,
  );
  const matches = findings.filter(({ source }) => source === 'ssh2-sftp-client');
  assert.equal(matches.length, 1);
  assert.equal(matches[0].action, 'replace');
  assert.equal(matches[0].importer, matches[0].resolved);
  assert.deepEqual(await request(code), {
    status: 200,
    body: JSON.stringify(['13.0.1', true, true, true]),
  });
});

test('only the old XZ wrapper forwards its discarded memlimit', async (t) => {
  const root = await mkdtemp(join(import.meta.dirname, 'worker-scope-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const name = 'node-liblzma';
  const dir = join(root, 'node_modules', name);
  const file = join(dir, 'lib/wasm/decompress.js');
  await mkdir(dirname(file), { recursive: true });
  const other = 'function other(input) { return streamBufferDecode(input); }\n';
  const wrapper =
    'export async function unxzAsync(buffer, _opts) { const input = toUint8Array(buffer); return streamBufferDecode(input); }';
  const resolver = createResolver();
  await writeFile(file, other + wrapper);
  for (const version of ['3.0.0', '5.0.0', '5.0.1']) {
    await writeFile(join(dir, 'package.json'), JSON.stringify({ name, version }));
    const expected =
      version === '5.0.1'
        ? undefined
        : other + wrapper.replace('Decode(input)', 'Decode(input, _opts?.memlimit)');
    assert.equal(resolver.transform(file, other + wrapper), expected);
    if (expected) assert.equal(resolver.transform(file, expected), undefined);
    assert.equal(resolver.transform(file, wrapper.replace('_opts', 'options') + other), undefined);
    assert.equal(
      resolver.transform(file, wrapper.replace('streamBufferDecode', 'custom') + other),
      undefined,
    );
  }
});

test('only the installed package, verified file and version can trigger source edits', async (t) => {
  const resolver = createResolver();
  const root = await mkdtemp(join(import.meta.dirname, 'worker-scope-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const name = '@upstash/qstash';
  const dir = join(root, 'node_modules', name);
  await mkdir(dir, { recursive: true });
  const file = join(dir, 'index.js');
  const body =
    'var $=m=>"node:"+m; const local=()=>import($("fs")); const other=()=>import(otherName("fs")); const text=\'import($("fs"))\';';
  await writeFile(file, body);
  const manifest = (version, pkg = name) =>
    writeFile(join(dir, 'package.json'), JSON.stringify({ name: pkg, version }));
  await manifest('2.13.0');
  const code = resolver.transform(file, body);
  assert.ok(code.includes('Promise.reject('));
  assert.ok(code.includes('import(otherName("fs"))'));
  assert.ok(code.includes('const text=\'import($("fs"))\''));
  for (const path of [file + '?raw', '\0' + file, join(dir, 'unrelated.js')])
    assert.equal(resolver.transform(path, body), undefined);
  for (const options of [{ exclude: [name] }, { overrides: { [name]: './custom.js' } }])
    assert.equal(createResolver(options).transform(file, body), undefined);
  const events = [];
  const audit = createResolver({ mode: 'audit', onFinding: (e) => events.push(e) });
  assert.equal(audit.transform(file, body), undefined);
  assert.equal(events.length, 1);
  const [finding] = events;
  assert.equal(finding.source, name);
  assert.equal(finding.action, 'replace');
  assert.equal(finding.importer, file);
  assert.equal(finding.resolved, file);
  assert.equal(finding.replacement, undefined);
  assert.equal(resolver.transform(file, code), undefined);
  assert.equal(resolver.transform(file, 'const local=()=>import($("fs"))'), undefined);
  assert.equal(
    resolver.transform(file, 'var $=m=>"node:"+m; const local=()=>import($("path"))'),
    undefined,
  );
  assert.equal(await readFile(file, 'utf8'), body);
  await manifest('2.13.1');
  assert.equal(resolver.transform(file, body), undefined);
  await manifest('2.13.0', 'other');
  assert.equal(resolver.transform(file, body), undefined);
});

test('Buffer and Web Crypto edits require a verified version, entry and original loader', async (t) => {
  const root = await mkdtemp(join(import.meta.dirname, 'worker-scope-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const resolver = createResolver({ nodeCompat: false, mode: 'strict' });
  const cases = [
    ['safer-buffer', '2.1.2', 'safer.js', "var buffer = require('buffer')"],
    ['bcryptjs', '3.0.3', 'index.js', 'import nodeCrypto from "crypto";'],
    ['bcryptjs', '3.0.3', 'umd/index.js', 'factory(exports, require("crypto"));'],
    ['crypto-random-string', '5.0.0', 'index.js', "import {randomBytes} from 'node:crypto';"],
    [
      'crypto-random-string',
      '5.0.0',
      'browser.js',
      'createAsyncStringGenerator(specialRandomBytes, getRandomValues)',
    ],
    ['ulid', '2.4.0', 'dist/index.esm.js', 'const nodeCrypto = require("crypto");'],
  ];
  for (const [name, version, entry, loader] of cases) {
    const dir = join(root, 'node_modules', name);
    const file = join(dir, entry);
    await mkdir(dirname(file), { recursive: true });
    const original =
      name === 'ulid'
        ? loader + '\nconst read = () => nodeCrypto.randomBytes(1).readUInt8() / 0xff;'
        : await readFile(join(import.meta.dirname, '..', 'node_modules', name, entry), 'utf8');
    const manifest = (v) =>
      writeFile(join(dir, 'package.json'), JSON.stringify({ name, version: v }));
    await writeFile(file, original);
    await manifest(version);
    const code = resolver.transform(file, original);
    assert.ok(code && !code.includes(loader), file);
    assert.equal(resolver.transform(file, code), undefined);
    assert.equal(resolver.transform(file, loader), undefined);
    assert.equal(resolver.transform(file, original.replace(loader, '/* custom */')), undefined);
    assert.equal(resolver.transform(join(dir, 'other.js'), original), undefined);
    for (const options of [
      { exclude: [name] },
      { registry: false },
      { overrides: { [name]: './custom.js' } },
    ])
      assert.equal(createResolver(options).transform(file, original), undefined);
    await manifest(version + '-untested');
    assert.equal(resolver.transform(file, original), undefined);
  }
});

test('native and WASM rewrites leave customized loaders and unrelated imports alone', async () => {
  const resolver = createResolver();
  const native = require.resolve('node-liblzma');
  const root = dirname(native);
  const custom =
    "import * as path from 'node:path';\nconst workers = os.cpus().length;\nexport const binding = require('node-gyp-build')(customPath)";
  for (const file of [
    native,
    join(root, 'wasm/bindings.js'),
    join(root, 'wasm/stream.js'),
    join(root, 'lzma.inline.js'),
  ]) {
    assert.equal(resolver.transform(file, custom), undefined);
    const original = await readFile(file, 'utf8');
    const result = resolver.transform(file, original);
    assert.ok(result, file);
    assert.equal(resolver.transform(file, result), undefined);
  }
  for (const name of ['node-gyp-build', 'cpu-features', 'fs/other', 'child_process']) {
    assert.equal(resolver.has(name), false);
  }
  // Keep normal Worker filesystem helpers. No liblzma entry should opt
  // into request-local descriptor tracking reserved for fs-ext users.
  for (const name of ['fs', 'node:fs', 'fs/promises', 'node:fs/promises']) {
    assert.equal(resolver.has(name), true);
    assert.match(resolver.resolve(name, native), /native-fs(?:-promises)?\.js$/);
    assert.match(
      resolver.resolve(name, join(root, 'wasm/bindings.js')),
      /native-fs(?:-promises)?\.js$/,
    );
  }
});

test('strict mode reports Node requirements only on SSH and native XZ files', async () => {
  const resolver = createResolver({ mode: 'strict', nodeCompat: false });
  for (const [path, reason] of [
    [require.resolve('ssh2/lib/agent.js'), /SSH .*nodejs_compat/],
    [require.resolve('node-liblzma'), /Buffer.*nodejs_compat.*browser/],
  ]) {
    const code = await readFile(path, 'utf8');
    assert.throws(() => resolver.transform(path, code), reason);
  }
});

test('both ssh2 module shapes authenticate the exact header and payload slices', () => {
  const factory = require('../dist/adapters/ssh2-poly1305.cjs');
  const key = Uint8Array.from({ length: 32 }, (_, i) => i);
  const input = Uint8Array.of(0, 0, 0, 3, 1, 2, 3);
  for (const binding of [factory, factory()]) {
    const addr = binding._malloc(16);
    binding.cwrap('poly1305_auth')(addr, input, 4, input.subarray(4), 3, key);
    assert.deepEqual(binding.HEAPU8, poly1305(input, key));
  }
});

test('workerd negotiates immediate and delayed SSH compression and opens SFTP', async (t) => {
  const { code, findings } = await build(t, "export {default} from '../ssh-worker.mjs'");
  for (const name of ['ssh2', 'ssh2-streams', 'ssh2-sftp-client'])
    assert.ok(
      findings.some(
        (f) => f.source === name && f.trail.some((path) => path.endsWith('ssh-worker.mjs')),
      ),
      name,
    );
  assert.ok(findings.some((f) => f.source === 'ssh2' && f.resolved.endsWith('zlib.js')));
  assert.doesNotMatch(
    code,
    /createInflate\(\)\._handle|sshcrypto\.node|cpufeatures\.node|node:child_process|WebAssembly\.instantiate|new Function\(/,
  );
  assert.deepEqual(await request(code), {
    status: 200,
    body: JSON.stringify(['13.0.1', '/fixture/sample.txt', true, 'function', 1]),
  });
});

test('QStash preserves publishing and the Worker health check without any Node imports', async (t) => {
  const { code, findings } = await build(
    t,
    `
    import {Client} from '@upstash/qstash'
    import {serve} from '@upstash/qstash/cloudflare'
    const {Receiver}=require('@upstash/qstash')
    export default {async fetch(){
      let health=0
      const published=[]
      globalThis.fetch=async (url,init)=>{
        if(url.endsWith('/v2/keys')) {health++;return Response.json({})}
        published.push([init.method,JSON.parse(init.body)])
        return Response.json({messageId:'abc'})
      }
      const client=new Client({token:'fixture',baseUrl:'https://qstash.invalid'})
      const result=await client.publishJSON({url:'https://example.invalid',body:{ok:true}})
      const local=new Client({devMode:true})
      await local.publishJSON({url:'https://example.invalid',body:{dev:true}})
      return Response.json([typeof serve,typeof Receiver,result.messageId,health>0,published])
    }}
  `,
    false,
  );
  assert.ok(findings.some((f) => f.resolved.endsWith('index.js')));
  assert.ok(findings.some((f) => f.resolved.endsWith('.mjs')));
  assert.doesNotMatch(code, /\bimport\s*\(/);
  const expected = {
    status: 200,
    body: JSON.stringify([
      'function',
      'function',
      'abc',
      true,
      [
        ['POST', { ok: true }],
        ['POST', { dev: true }],
      ],
    ]),
  };
  for (const flags of [[], ['nodejs_compat']])
    assert.deepEqual(await request(code, flags), expected);
});

// The reference stream was produced by printf 'Worker XZ\n' | xz --check=crc64.
const reference =
  '/Td6WFoAAATm1rRGBMAOCiEBFgAAAAAAAAAAAEoGmCUBAAlXb3JrZXIgWFoKAAAACW+uRzAkj5YAASoKHZA4rx+2830BAAAAAARZWg==';

test('the browser, inline and wasm XZ entry points work without Node or WebAssembly', async (t) => {
  const { code, findings } = await build(
    t,
    `
    import * as web from 'node-liblzma'
    import * as inline from 'node-liblzma/inline'
    import * as wasm from 'node-liblzma/wasm'

    async function transform(stream, data) {
      const out = new Response(stream.readable).arrayBuffer()
      const writer = stream.writable.getWriter()
      await writer.write(data.subarray(0, 5))
      await writer.write(data.subarray(5))
      await writer.close()
      return new Uint8Array(await out)
    }
    export default {async fetch() {
      const text = bytes => new TextDecoder().decode(bytes)
      const fixture = Uint8Array.from(atob('${reference}'), c => c.charCodeAt(0))
      const data = new TextEncoder().encode('[圧縮テスト]').subarray(1, -1)
      const compressed = await new Promise((resolve, reject) =>
        web.xz(data, {check: web.LZMA_CHECK_SHA256}, (e,b) => e ? reject(e) : resolve(b)))
      const checks = [web.isXZ(compressed), web.parseFileIndex(compressed).check]
      await inline.ensureInlineInit()
      checks.push(text(await inline.unxzAsync(compressed)))
      checks.push(text(await wasm.unxzAsync(await inline.xzAsync('🌳'))))
      const encoded = await transform(inline.createXz(), data)
      checks.push(text(await transform(web.createUnxz(), encoded)))
      checks.push(text(await web.unxzAsync(fixture)))
      for (const run of [
        () => web.xzSync(data),
        () => web.unxzAsync(fixture, {memlimit: 1n}),
        () => web.xzAsync(data, {preset: 10}),
        () => web.unxzAsync(fixture.slice(0, 2))
      ]) {
        try { await run() } catch (e) { checks.push(e instanceof web.LZMAError && e.errno) }
      }
      return Response.json(checks)
    }}
  `,
    false,
  );
  assert.ok(findings.some((f) => f.resolved.endsWith('lib/wasm/bindings.js')));
  assert.doesNotMatch(code, /node-gyp-build|WebAssembly\.|import\("node:|from "node:/);
  const expected = {
    status: 200,
    body: JSON.stringify([true, 10, '圧縮テスト', '🌳', '圧縮テスト', 'Worker XZ\n', -1, 6, 8, 10]),
  };
  for (const flags of [[], ['nodejs_compat']])
    assert.deepEqual(await request(code, flags), expected);
});

test('the installed Node XZ wrapper drains small buffers and retains its stream and error APIs', async (t) => {
  // Select the Node entry even though the CLI normally uses browser conditions.
  const { code, findings } = await build(
    t,
    `
    import * as xz from '../../node_modules/node-liblzma/lib/lzma.js'
    import {Buffer} from 'node:buffer'

    async function transform(stream, data) {
      const chunks = []
      stream.write(data.subarray(0, 17))
      stream.end(data.subarray(17))
      for await (const chunk of stream) chunks.push(chunk)
      return Buffer.concat(chunks)
    }
    export default {async fetch() {
      const original = Buffer.from('abcdef'.repeat(12288))
      const options = {check: xz.check.CRC64, chunkSize: 1024}
      const compressed = xz.xzSync(original, options)
      const decoded = xz.unxzSync(compressed, options)
      const combined = Buffer.concat([compressed,Buffer.alloc(4),compressed])
      const info = xz.parseFileIndex(combined)
      const encoded = await transform(xz.createXz(options),original)
      const streamed = await transform(xz.createUnxz(options),encoded)
      const promised = await xz.unxzAsync(await xz.xzAsync(original, options), options)
      const checks = [xz.hasThreads(),Buffer.isBuffer(decoded),decoded.equals(original),
        info.check,info.uncompressedSize,info.streamCount,info.blockCount,
        xz.unxzSync(combined).equals(Buffer.concat([original,original])),
        streamed.equals(original),promised.equals(original)]
      const corrupt = Buffer.from(compressed)
      corrupt[corrupt.length - 5] ^= 1
      for(const run of [
        () => xz.unxzSync(corrupt),
        () => xz.unxzSync(compressed, {memlimit: 1}),
        () => xz.xzSync(original, {filters:[xz.filter.X86]}),
        () => xz.xzSync(original, {chunkSize: 0})
      ]) {
        try { run() } catch (e) { checks.push(e instanceof xz.LZMAError && e.errno) }
      }
      return Response.json(checks)
    }}
  `,
  );
  assert.ok(findings.some((f) => f.resolved.endsWith('lib/lzma.js')));
  assert.doesNotMatch(code, /node-gyp-build|WebAssembly\./);
  assert.deepEqual(await request(code), {
    status: 200,
    body: JSON.stringify([false, true, true, 4, 147456, 2, 2, true, true, true, 9, 6, 8, 8]),
  });
});

test('a repeated dist manifest must agree with the installed package and version', async (t) => {
  const dir = await mkdtemp(join(import.meta.dirname, 'worker-scope-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const name = 'ts-json-schema-generator';
  const version = '3.0.0';
  const pkg = join(dir, 'node_modules', name);
  const nested = join(pkg, 'dist/package.json');
  const file = join(pkg, 'dist/factory/generator.js');
  await mkdir(dirname(file), { recursive: true });
  const source =
    'exports.createGenerator = createGenerator; function createGenerator(config){const ownsProgram = !config.tsProgram;}';
  await writeFile(file, source);
  await writeFile(join(pkg, 'package.json'), JSON.stringify({ name, version }));
  const resolver = createResolver();
  for (const patch of [{ name: 'unrelated' }, { version: '3.0.1' }, {}]) {
    await writeFile(nested, JSON.stringify({ name, version, ...patch }));
    const result = resolver.transform(file, source);
    if (Object.keys(patch).length) assert.equal(result, undefined);
    else assert.match(result, /compilers\/schema.cjs/);
  }
  await writeFile(join(pkg, 'package.json'), JSON.stringify({ name: 'alias', version }));
  assert.equal(resolver.transform(file, source), undefined);
});
