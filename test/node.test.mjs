import assert from 'node:assert/strict';
import * as native from 'node:buffer';
import { execFile } from 'node:child_process';
import { getEventListeners } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { SourceMap as NativeMap, stripTypeScriptTypes } from 'node:module';
import { join } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';

import { cloudflare } from '@cloudflare/vite-plugin';
import { build } from 'esbuild';
import phinbel, { createResolver, defaultRegistry } from 'phinbel';
import { createBuilder } from 'vite';

import buffer, { Buffer as Bytes, isLatin1 } from '../dist/adapters/node/native-buffer.js';
import { partial } from '../dist/adapters/node/partial.js';
import { SourceMap } from '../dist/adapters/node/source-map.js';
import { strip } from '../dist/adapters/node/strip-types.js';
import { debounce, throttle } from '../dist/adapters/node/timing.js';
import { config, request } from './workerd.mjs';

async function project(t) {
  const root = await mkdtemp(join(import.meta.dirname, 'worker-node-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

test('runtime supplements are independent and preserve shims, subpaths and explicit settings', () => {
  const importer = import.meta.filename;
  for (const id of [
    'buffer',
    'fs',
    'fs/promises',
    'stream/web',
    'util',
    'module',
    'readline',
    'readline/promises',
  ]) {
    const name = 'node:' + id;
    assert.ok(defaultRegistry.builtins.includes(name));
    const filename = id.replace('/', '-');
    const dir = join(import.meta.dirname, '../dist/adapters/node');
    for (const source of [id, name]) {
      const findings = [];
      const settings = {
        nodeCompat: true,
        registry: { builtins: [name] },
        onFinding: (item) => findings.push(item),
      };
      const resolver = createResolver(settings);
      assert.equal(resolver.resolve(source, importer), join(dir, 'native-' + filename + '.js'));
      assert.equal(
        resolver.resolve(source, importer, null, 'require'),
        join(dir, 'native-' + filename + '.cjs'),
      );
      assert.equal(resolver.resolve(source, join(dir, 'native-' + filename + '.js')), undefined);
      assert.equal(resolver.resolve(source, importer, '/project/shim.js'), undefined);
      assert.equal(resolver.resolve(source, importer, 'virtual:alias'), undefined);
      assert.equal(resolver.resolve(source + '/other', importer), undefined);
      assert.equal(resolver.resolve(source + '?raw', importer), undefined);
      assert.equal(resolver.resolve('node:zlib', importer), undefined);
      assert.equal(
        createResolver({ ...settings, mode: 'audit' }).resolve(source, importer),
        undefined,
      );
      assert.equal(createResolver({ registry: false }).resolve(source, importer), undefined);
      assert.equal(createResolver({ exclude: [source] }).resolve(source, importer), undefined);
      assert.equal(findings.length, 3);
      assert.ok(findings.every((item) => item.version === 'builtin' && item.action === 'replace'));
      const portable = createResolver({ nodeCompat: false }).resolve(source, importer);
      assert.equal(
        portable,
        ['module', 'util', 'fs', 'fs/promises'].includes(id)
          ? undefined
          : join(dir, filename + '.js'),
      );
    }
  }
});

test('buffer counts decoded UTF-16 code units across encodings and malformed byte sequences', () => {
  assert.equal(Bytes, buffer.Buffer);
  assert.equal(Bytes.from, native.Buffer.from);
  assert.equal(buffer.transcode, native.transcode);
  assert.equal(isLatin1(''), true);
  assert.equal(isLatin1('\0\x80\xff'), true);
  assert.equal(isLatin1('Ā'), false);
  assert.equal(isLatin1('€'), false);
  assert.throws(() => isLatin1(Uint8Array.of(1)), { code: 'ERR_INVALID_ARG_TYPE' });
  for (const data of [
    Buffer.alloc(0),
    Buffer.from('hello \ufeff🎁'),
    Buffer.from([0xf0, 0x9f]),
    Buffer.from([0xe0, 0x80, 0x80]),
    Buffer.from([0xed, 0xa0, 0x80, 0xc3, 0xd0, 0xf5]),
    Buffer.from([0xf4, 0x8f, 0xbf, 0xbf, 0xe1, 0x88, 65]),
    Buffer.from(Array.from({ length: 256 }, (_, i) => i)),
    Buffer.from([0xff, 0xc3, 0xa9, 0]).subarray(1, 3),
  ]) {
    for (const encoding of [
      'utf8',
      'UTF-8',
      'utf16le',
      'ucs-2',
      'ascii',
      'binary',
      'latin1',
      'base64',
      'base64url',
      'hex',
    ])
      assert.equal(
        Bytes.stringLength(data, encoding),
        data.toString(encoding).length,
        encoding + ' ' + data.toString('hex'),
      );
  }
  assert.equal(Bytes.stringLength(new Uint16Array([0, 12, 0]).subarray(1, 2), 'hex'), 4);
  const detached = new ArrayBuffer(3);
  const view = new Uint8Array(detached);
  structuredClone(detached, { transfer: [detached] });
  assert.equal(Bytes.stringLength(detached), 0);
  assert.equal(Bytes.stringLength(view), 0);
  assert.throws(() => Bytes.stringLength('abc'), { code: 'ERR_INVALID_ARG_TYPE' });
  assert.throws(() => Bytes.stringLength(new DataView(new ArrayBuffer(1))), {
    code: 'ERR_INVALID_ARG_TYPE',
  });
  assert.throws(() => Bytes.stringLength(Buffer.alloc(0), 'bad'), { code: 'ERR_UNKNOWN_ENCODING' });
});

test('partial deep equality handles ordered arrays, nested collections, cycles and special values', () => {
  // Node's partial comparison ignores prototypes, including class instances.
  class Record {
    value = 1;
  }
  assert.equal(partial(new Record(), { value: 1 }), true);
  assert.equal(partial({ value: 1 }, new Record()), true);
  assert.equal(partial(new Record(), { value: 2 }), false);
  const symbol = Symbol();
  const a = { data: [0, 1, { x: 1, y: 2 }, 3], [symbol]: 2 },
    b = { data: [1, { y: 2 }], [symbol]: 2 };
  a.self = a;
  b.self = b;
  assert.ok(partial(a, b));
  b[symbol] = 1;
  assert.equal(partial(a, b), false);
  assert.equal(partial([1, 2, 3], [3, 1]), false);
  assert.equal(partial([, 1, 2], [undefined, 2]), false);
  assert.equal(partial([1], Array(2)), false);
  assert.equal(
    partial(
      new Map([[{ id: 1, extra: 1 }, new Set([[1, 2, 3]])]]),
      new Map([[{ id: 1 }, new Set([[1, 3]])]]),
    ),
    true,
  );
  assert.equal(partial(/a/i, /a/), false);
  assert.equal(partial(0, -0), false);
  assert.equal(partial(new Date(0), new Date(1)), false);
  assert.equal(partial(NaN, NaN), true);
  assert.equal(partial(Object(0), Object(-0)), false);
  assert.equal(partial(new URL('https://example.org/a'), new URL('https://example.org/b')), false);
  assert.equal(partial(new Error('message'), new Error()), true);
  assert.equal(partial(new Error('message'), new Error('message', { cause: undefined })), false);
  assert.equal(partial(new Error('x', { cause: 1 }), new Error('x', { cause: undefined })), true);
  assert.equal(partial(new AggregateError([0, 1, 2]), new AggregateError([0, 2])), true);
  assert.equal(partial(new AggregateError([0, 1, 2]), new AggregateError([2, 0])), false);
  const trouble = new Error('getter');
  assert.throws(
    () =>
      partial(
        {
          get x() {
            throw trouble;
          },
        },
        { x: 1 },
      ),
    trouble,
  );
});

test('debounce coalesces trailing calls, leads once and aborts only pending work', async () => {
  const calls = [];
  const run = debounce(function task(x) {
    assert.equal(this, run);
    calls.push(x);
    return x * 2;
  }, 200);
  assert.equal(run.name, 'task');
  assert.equal(run.length, 1);
  assert.equal(run.unref().ref(), run);
  const one = run(1),
    two = run(2);
  assert.equal(run.pending, two);
  assert.equal(run.pendingCount, 2);
  run.flush();
  assert.deepEqual(await Promise.all([one, two]), [4, 4]);
  assert.deepEqual(calls, [2]);
  assert.equal(run.pending, null);
  const ac = new AbortController();
  const lead = debounce((x) => x, 200, { leading: true, rejectOnCancel: true, signal: ac.signal });
  assert.equal(await lead(1), 1);
  const superseded = lead(2);
  const pending = lead(3);
  await assert.rejects(superseded, { name: 'AbortError', code: 'ABORT_ERR' });
  assert.equal(lead.pendingCount, 1);
  ac.abort('stop');
  await assert.rejects(pending, { name: 'AbortError', cause: 'stop' });
  await assert.rejects(lead(4), { code: 'ABORT_ERR' });
  assert.throws(() => debounce(() => {}, -1), { code: 'ERR_OUT_OF_RANGE' });
  assert.throws(() => debounce(() => {}, 0, { signal: ac.signal }), { code: 'ABORT_ERR' });
  const err = new Error('task');
  await assert.rejects(
    debounce(() => {
      throw err;
    }, 0)(),
    err,
  );
});

test('idle scheduling helpers detach from a shared abort signal and reject future calls', async () => {
  const ac = new AbortController();
  const options = { signal: ac.signal };
  const listeners = () => getEventListeners(ac.signal, 'abort').length;
  const later = debounce((x) => x, 10_000, options);
  const limited = throttle((x) => x, 1, 10_000, options);
  assert.equal(listeners(), 0);
  const pending = later(1);
  assert.equal(listeners(), 1);
  later.flush();
  assert.equal(await pending, 1);
  assert.equal(listeners(), 0);
  assert.equal(await limited(2), 2);
  const queued = limited(3);
  assert.equal(listeners(), 1);
  limited.cancel();
  await assert.rejects(queued, { code: 'ABORT_ERR' });
  assert.equal(listeners(), 0);
  ac.abort('done');
  for (const fn of [later, limited]) await assert.rejects(fn(4), { cause: 'done' });
});

test('throttle reserves concurrency until settlement and releases queues in order', async () => {
  const { promise, resolve } = Promise.withResolvers();
  const calls = [];
  const run = throttle(
    function task(i) {
      assert.equal(this, run);
      calls.push(i);
      return i === 1 ? promise : i;
    },
    2,
    0,
    { concurrency: 1, maxPending: 2 },
  );
  const first = run(1),
    second = run(2),
    third = run(3);
  assert.equal(run.unref().ref(), run);
  assert.equal(run.pendingCount, 2);
  assert.equal(run.pending, third);
  assert.equal(run.activeCount, 1);
  assert.equal(run.hasImmediateCapacity(), false);
  assert.deepEqual(calls, [1]);
  await assert.rejects(run(4), { code: 'ERR_THROTTLED' });
  resolve(1);
  assert.deepEqual(await Promise.all([first, second, third]), [1, 2, 3]);
  assert.deepEqual(calls, [1, 2, 3]);
  assert.equal(run.activeCount, 0);
  assert.equal(run.hasImmediateCapacity(), true);
  for (const strict of [true, false]) {
    const ac = new AbortController();
    const limited = throttle((x) => x, 1, 1000, { signal: ac.signal, strict });
    assert.equal(await limited(1), 1);
    const next = limited(2);
    limited.cancel('cancelled');
    await assert.rejects(next, { name: 'AbortError', cause: 'cancelled' });
    assert.equal(await limited(3), 3);
    const stop = limited(4);
    ac.abort('reason');
    await assert.rejects(stop, { code: 'ABORT_ERR', cause: 'reason' });
    await assert.rejects(limited(5), { name: 'AbortError' });
  }
  const dropped = throttle(() => 1, 1, 1000, { overflow: 'drop' });
  await dropped();
  await assert.rejects(dropped(), { code: 'ERR_THROTTLED' });
  assert.throws(() => throttle(() => {}, 0, 100), { code: 'ERR_OUT_OF_RANGE' });
  assert.throws(() => throttle(() => {}, 1, 100, { overflow: 'other' }), {
    code: 'ERR_INVALID_ARG_VALUE',
  });
});

test('source maps match Node for generated offsets, unmapped segments and indexed sections', () => {
  const map = {
    version: 3,
    sources: ['a.ts', 'b.ts'],
    names: ['first', 'second'],
    mappings: 'EAAAA,IAAK;A;ICCLC',
  };
  for (const payload of [
    map,
    {
      version: 3,
      sections: [
        { offset: { line: 1, column: 3 }, map },
        { offset: { line: 6, column: 2 }, map },
      ],
    },
  ]) {
    const expected = new NativeMap(payload),
      actual = new SourceMap(payload);
    assert.deepEqual(actual.payload, payload);
    assert.notEqual(actual.payload, payload);
    for (let line = 0; line <= 10; line++) {
      for (let column = 0; column < 12; column++) {
        assert.deepEqual(actual.findEntry(line, column), expected.findEntry(line, column));
        assert.deepEqual(
          actual.findOrigin(line + 1, column + 1),
          expected.findOrigin(line + 1, column + 1),
        );
      }
    }
  }
});

const worker = String.raw`
  import buffer,{Buffer,isLatin1} from 'node:buffer'
  import {parseArgs,format,isPartialDeepStrictEqual,markPromiseAsHandled,debounce,throttle} from 'node:util'
  import m,{SourceMap,createRequire,findPackageJSON,findSourceMap,isBuiltin,builtinModules} from 'node:module'
  import readline,{createInterface} from 'node:readline'
  import promises from 'node:readline/promises'
  import {Readable,PassThrough} from 'node:stream'
  import fs from 'node:fs'
  import files from 'node:fs/promises'
  import web from 'node:stream/web'
  import cjs from 'consumer'

  export default {async fetch(){
    const native = process.getBuiltinModule('node:buffer')
    const numbers = new Uint16Array([5,6,0xffff,7])
    const copy = Buffer.copyBytesFrom(numbers.subarray(1),1,1)
    numbers.fill(0)
    let invalid
    try {Buffer.copyBytesFrom(numbers,-1)} catch(e) {invalid=e.code}
    // Like Node, an empty selection returns before validating unused arguments.
    const empty = [Buffer.copyBytesFrom(new Uint8Array(), -1).length,
      Buffer.copyBytesFrom(numbers, numbers.length, -1).length]
    const flags = parseArgs({
      options:{color:{type:'boolean',multiple:true},out:{type:'string',short:'o'}},
      args:['--color','-ofile','--no-color','--','tail'],allowNegative:true,allowPositionals:true,tokens:true,
    })
    const named = parseArgs({
      options:{color:{type:'boolean',default:true},'no-color':{type:'string'},debug:{type:'boolean',multiple:true,default:[true]}},
      args:['--no-color=auto','--no-debug','--debug','--no-debug'],allowNegative:true,
    })
    const p=Promise.reject(new Error('still visible'))
    markPromiseAsHandled(p)
    const later=debounce(x=>x,5)
    const limited=throttle(x=>x,1,2,{strict:true})
    const scheduled=await Promise.all([later('a'),later('b'),limited(1),limited(2)])
    const req=createRequire('file:///tmp/index.js')
    const entry=new m.Module('mod')
    const sm=new SourceMap({version:3,sources:['main.ts'],names:[],mappings:'AAAA;AACA'})
    const stripped=m.stripTypeScriptTypes('const value: number = 42;')
    let unsupported
    try {m.stripTypeScriptTypes('enum Value {Member}')}catch(e){unsupported=e.code}
    fs.mkdirSync('/tmp/src')
    fs.mkdirSync('/tmp/node_modules/@scope/pkg',{recursive:true})
    fs.writeFileSync('/tmp/node_modules/@scope/pkg/package.json','{}')
    fs.writeFileSync('/tmp/package.json','{}')
    fs.writeFileSync('/tmp/src/entry.js','')
    const lines=[]
    const r=createInterface({input:Readable.from(['first\r','\nsecond','🌐\nlast'])})
    for await (const line of r)lines.push(line)
    const input=new PassThrough()
    const questions=promises.createInterface({input})
    const answer=questions.question('answer?')
    input.write('yes\n')
    const response=await answer
    questions.close()
    const dynamic=await import('readline/promises')
    const {path,handle}=await files.mkstemp('/tmp/test-')
    await handle.writeFile('hello\nworker')
    const fromFile=[]
    for await(const line of handle.readLines({start:0}))fromFile.push(line)
    const body=fs.openAsBlobSync(path)
    const streamed=[]
    for await(const chunk of body.textStream())streamed.push(chunk)
    fs.unlinkSync(path)
    return Response.json({
      buffer:[copy.toString('hex'),Buffer.isBuffer(copy),copy instanceof native.Buffer,invalid,empty,
        Buffer.stringLength(Buffer.from('🌐')),(await import('node:buffer')).Buffer===buffer.Buffer,
        isLatin1('é'),isLatin1('Ā'),Buffer.from===native.Buffer.from,buffer.isUtf8===native.isUtf8,
        native.Buffer.stringLength === globalThis.Buffer.stringLength],
      util:[format===process.getBuiltinModule('node:util').format,flags.values,flags.positionals,flags.tokens[2].name,named.values,
        isPartialDeepStrictEqual({a:[1,2,3]},{a:[1,3]}),isPartialDeepStrictEqual({x:1},{x:2}),await p.catch(e=>e.message),scheduled],
      module:[m===m.Module,entry.id,entry instanceof m.Module,req('node:buffer').Buffer===native.Buffer,
        req.resolve('node:path'),req.resolve.paths('fs'),isBuiltin('node:missing'),isBuiltin('fs'),
        builtinModules.includes('node:test'),isBuiltin('test'),m.wrap===process.getBuiltinModule('node:module').wrap,
        findPackageJSON('./entry.js','/tmp/src/app.js'),findPackageJSON(new URL('file:///tmp/src/entry.js')),
        findPackageJSON('@scope/pkg/sub','/tmp/src/app.js'),findSourceMap('/tmp/missing.js')===undefined,
        sm.findOrigin(2,3),stripped,unsupported],
      lines:[lines,response,r instanceof process.getBuiltinModule('node:events').EventEmitter,dynamic.createInterface===promises.createInterface,readline.promises===promises],
      fs:[fromFile,streamed.join(''),files===fs.promises,cjs.fs===fs,cjs.files===files,
        body instanceof buffer.Blob,cjs.web===web,typeof web.ReadableStreamTee],
      commonjs:[cjs.module===m,cjs.buffer===buffer,cjs.debounce===debounce,cjs.readline===readline,cjs.promises===promises]
    })
  }}
`;

const expected = {
  buffer: ['ffff', true, true, 'ERR_OUT_OF_RANGE', [0, 0], 2, true, true, false, true, true, true],
  util: [
    true,
    { color: [true, false], out: 'file' },
    ['tail'],
    'color',
    { color: true, 'no-color': 'auto', debug: [false, true, false] },
    true,
    false,
    'still visible',
    ['b', 'b', 1, 2],
  ],
  module: [
    true,
    'mod',
    true,
    true,
    'node:path',
    null,
    false,
    true,
    true,
    false,
    true,
    '/tmp/package.json',
    '/tmp/package.json',
    '/tmp/node_modules/@scope/pkg/package.json',
    true,
    { fileName: 'main.ts', lineNumber: 2, columnNumber: 3 },
    'const value         = 42;',
    'ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX',
  ],
  lines: [['first', 'second🌐', 'last'], 'yes', true, true, true],
  fs: [['hello', 'worker'], 'hello\nworker', true, true, true, true, true, 'function'],
  commonjs: [true, true, true, true, true],
};
async function fixture(t) {
  const root = await project(t);
  const consumer = join(root, 'node_modules/consumer');
  await mkdir(consumer, { recursive: true });
  await writeFile(join(consumer, 'package.json'), '{"name":"consumer","main":"index.cjs"}');
  await writeFile(
    join(consumer, 'index.cjs'),
    `
    module.exports={module:require('module'), buffer:require('buffer'), debounce:require('util').debounce,
      readline:require('readline'),promises:require('readline/promises'),
      fs:require('fs'),files:require('fs/promises'),web:require('stream/web')}
  `,
  );
  await writeFile(join(root, 'worker.js'), worker);
  return root;
}

test('CLI uses the Worker host with zero config, Wrangler and modern compatibility dates', async (t) => {
  const root = await fixture(t);
  const cli = join(import.meta.dirname, '../dist/cli.js');
  for (const settings of [
    null,
    config,
    { compatibilityDate: '2026-12-17', compatibilityFlags: [] },
  ]) {
    if (settings)
      await writeFile(
        join(root, 'wrangler.json'),
        JSON.stringify({
          compatibility_date: settings.compatibilityDate,
          compatibility_flags: settings.compatibilityFlags,
        }),
      );
    const { stdout } = await promisify(execFile)(
      process.execPath,
      [cli, 'build', 'worker.js', '-o', 'bundle.mjs', '--json', '--strict'],
      { cwd: root },
    );
    const { findings, errors } = JSON.parse(stdout);
    assert.deepEqual(errors, []);
    assert.ok(
      findings.some(
        (row) => row.source === 'module' && row.trail.some((file) => file.endsWith('index.cjs')),
      ),
    );
    const code = await readFile(join(root, 'bundle.mjs'), 'utf8');
    if (settings) assert.doesNotMatch(code, /phinbel-buffer|phinbel-events|node_modules\/events\//);
    const result = await request(code, settings?.compatibilityFlags, settings?.compatibilityDate);
    assert.equal(result.status, 200, result.body);
    assert.deepEqual(JSON.parse(result.body), expected);
  }
});

test('Cloudflare Vite augments host modules with no configuration and retains CJS identity', async (t) => {
  const root = await fixture(t);
  await writeFile(
    join(root, 'cloudflare.config.ts'),
    'export default ' + JSON.stringify({ worker: { ...config, entrypoint: 'worker.js' } }),
  );
  const builder = await createBuilder({
    root,
    configFile: false,
    logLevel: 'error',
    plugins: [phinbel.vite(), cloudflare({ types: { generate: false } })],
  });
  await builder.buildApp();
  const code = await readFile(
    join(root, '.cloudflare/output/v1/workers/default/bundle/index.js'),
    'utf8',
  );
  const result = await request(code);
  assert.equal(result.status, 200, result.body);
  assert.deepEqual(JSON.parse(result.body), expected);
});

test('plain Worker buffers and readline work without Node imports or injected globals', async () => {
  const source = String.raw`
    import {Buffer,isLatin1,isUtf8,isAscii} from 'buffer'
    import {createInterface,promises} from 'node:readline'
    import rp from 'readline/promises'
    export default {async fetch(){
      const data=Buffer.from('🌐')
      const input=new ReadableStream({start(c){c.enqueue(data.subarray(0,2));c.enqueue(data.subarray(2));c.enqueue('\r');c.enqueue('\nend');c.close()}})
      const lines=[]
      for await(const line of createInterface({input}))lines.push(line)
      return Response.json([lines,promises===rp,Buffer.stringLength(data),isUtf8(data),isAscii(data),isLatin1('Ö'),
        Buffer.copyBytesFrom(data,1,2).toString('hex'),Buffer.copyBytesFrom(new Uint8Array(),-1).length,
        Buffer.copyBytesFrom(data,data.length+1,-1).length,typeof globalThis.Buffer,typeof globalThis.process])
    }}
  `;
  for (const nodeCompat of [undefined, false]) {
    const output = await build({
      bundle: true,
      write: false,
      platform: 'browser',
      format: 'esm',
      stdin: { contents: source, resolveDir: import.meta.dirname },
      plugins: [phinbel.esbuild({ nodeCompat })],
    });
    const code = output.outputFiles[0].text;
    assert.doesNotMatch(code, /from ['"]node:|require\(['"]node:/);
    assert.deepEqual(await request(code, []), {
      status: 200,
      body: JSON.stringify([
        ['🌐', 'end'],
        true,
        2,
        true,
        false,
        true,
        '9f8c',
        0,
        0,
        'undefined',
        'undefined',
      ]),
    });
  }
});

test('type stripping retains positions, handles erased imports and rejects runtime TS constructs', () => {
  for (const code of [
    'const value: number = 42;',
    'interface A {x:number} const x:A = {} as A;',
    "import type {X} from './a';\nexport type Row = X;\nexport function a<T>(foo?:T):T {return foo!;}",
    "import {type X, y, type Z as A} from './b';",
    'function add<T extends number>(this: Foo, x: T): T {return x as T}',
    'const val = (foo) as number satisfies T',
    'class C { [foo]?:string; [key]?(x: string):string{return x;} #private?: number; }',
    'class C { accessor x: string; }',
    'class X { [k: string]: number; static [k: string]: any; readonly [i: number]: T; }',
    'import type A = require("a"); import type B = X.Y;',
    'const x = <const>foo(a as B);',
    'const a = (x: number)\n: number => x;',
    'declare const foo: string; export type {foo};',
    'class Foo<T> implements I { readonly a?:T; private f(b: string):void {}}',
    'const y = async <\nT>(x:T) => x;',
    'const f = (x: string):\n string => x',
    'const z = foo()\ntype X = number;\n[1].forEach(fn)',
    'const label = "enum Foo {A}"; // type data\nconst x: number = 1;',
  ]) {
    assert.equal(strip(code), stripTypeScriptTypes(code), code);
  }
  // Node 26 keeps async attached even when the newline follows the generic.
  assert.equal(strip('const x = async <T>\n(a:T)=>a'), 'const x = async (  \n a  )=>a');
  assert.equal(
    strip('const x: T = 1;', { sourceUrl: 'example.ts' }),
    'const x    = 1;\n\n//# sourceURL=example.ts',
  );
  for (const syntax of [
    'enum E {x,y}',
    'namespace Foo { export const x = 2 }',
    'class X {constructor(private x: number){}}',
    'const x = <number>y',
  ]) {
    assert.throws(() => strip(syntax), { code: 'ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX' });
  }
  assert.throws(() => strip('let x: = 1'), { code: 'ERR_INVALID_TYPESCRIPT_SYNTAX' });
  assert.throws(() => strip('x', { mode: 'transform' }), { code: 'ERR_INVALID_ARG_VALUE' });
});

test('named imports of host functions and small helpers omit both parsers and portable dependencies', async () => {
  const output = await build({
    bundle: true,
    write: false,
    platform: 'browser',
    format: 'esm',
    metafile: true,
    stdin: {
      contents:
        "export {format,debounce} from 'node:util'; export {createRequire} from 'node:module'; export {isAscii} from 'node:buffer'; export {moveCursor} from 'node:readline';",
      resolveDir: import.meta.dirname,
    },
    plugins: [phinbel.esbuild({ nodeCompat: true })],
  });
  const included = Object.keys(Object.values(output.metafile.outputs)[0].inputs);
  assert.ok(!included.some((path) => /(?:parseargs|parser)\.js$/.test(path)), included);
  assert.doesNotMatch(
    output.outputFiles[0].text,
    /phinbel-buffer|phinbel-events|crlfDelay|ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX/,
  );
});
