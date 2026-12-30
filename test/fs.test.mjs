import assert from 'node:assert/strict';
import { once } from 'node:events';
import native from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';

import { build } from 'esbuild';
import phinbel from 'phinbel';

import promises from '../dist/adapters/node/native-fs-promises.js';
import fs from '../dist/adapters/node/native-fs.js';
import { Utf8Stream } from '../dist/adapters/node/native-utf8-stream.js';
import { request } from './workerd.mjs';

async function bundle(contents, options = { nodeCompat: true }) {
  const result = await build({
    bundle: true,
    write: false,
    format: 'esm',
    platform: 'browser',
    target: 'es2022',
    stdin: { contents, resolveDir: import.meta.dirname },
    plugins: [phinbel.esbuild(options)],
  });
  return result.outputFiles[0].text;
}

async function run(code, flags, date) {
  const result = await request(code, flags, date);
  assert.equal(result.status, 200, result.body);
  return JSON.parse(result.body);
}

test('Blob and File stream UTF-8 from the native byte source on plain and native Workers', async () => {
  const source = String.raw`
    import buffer,{Blob,File} from 'node:buffer'
    async function text(blob) {
      const chunks = []
      for await (const chunk of blob.textStream()) chunks.push(chunk)
      return chunks.join('')
    }
    export default {async fetch(){
      const b = new Blob(['\ufeff日本語',new Uint8Array([0xe2,0x82])])
      const f = new File([b,'!'],'note.txt',{type:'text/plain'})
      class Split extends Blob {
        stream() {
          return new ReadableStream({
            start(c) {
              c.enqueue(Uint8Array.of(0xf0,0x9f))
              c.enqueue(Uint8Array.of(0x8c,0x90))
              c.close()
            }
          })
        }
        text() { throw Error('must not buffer') }
        arrayBuffer() { throw Error('must not buffer') }
      }
      let cancelled
      class Pending extends Blob {
        stream() {return new ReadableStream({cancel(reason){ cancelled=reason }})}
      }
      await new Pending().textStream().cancel('stop')
      return Response.json({
        values:[await text(b),await text(b),await text(f),await text(f.slice(-1)),await text(b.slice(0,0)),await text(new Split())],
        types:[f.name,f.type,Blob===buffer.Blob,File===buffer.File,b instanceof globalThis.Blob,
          f instanceof Blob,f instanceof globalThis.File,f.slice() instanceof Blob,b instanceof Split,
          !Object.hasOwn(globalThis.Blob.prototype,'textStream') || Blob===globalThis.Blob],
        cancelled
      })
    }}
  `;
  for (const nodeCompat of [false, true]) {
    const code = await bundle(source, { nodeCompat });
    if (!nodeCompat) assert.doesNotMatch(code, /from ['"]node:|require\(['"]node:/);
    const results = await run(code, nodeCompat ? ['nodejs_compat'] : []);
    assert.deepEqual(results, {
      values: ['日本語�', '日本語�', '日本語�!', '!', '', '🌐'],
      types: ['note.txt', 'text/plain', true, true, true, true, true, true, false, true],
      cancelled: 'stop',
    });
  }
});

test('filesystem entries share real descriptors, callbacks, handles, bindings and Blob snapshots', async () => {
  const code = await bundle(String.raw`
    import fs,{mkstemp,mkstempSync,openAsBlob,openAsBlobSync} from 'node:fs'
    import p,{open,mkstemp as temp} from 'fs/promises'
    import {Blob} from 'buffer'
    import {Interface} from 'readline'
    const collect = async readable => {
      const parts=[]
      for await (const part of readable) parts.push(part)
      return parts
    }
    export default {async fetch(){
      const host = process.getBuiltinModule('node:fs')
      const api = process.getBuiltinModule('node:fs/promises')
      const prefix = '/tmp/phinbel-'
      const sync = mkstempSync(prefix)
      fs.writeSync(sync.fd,'first\r\n🌐\r\nlast')
      fs.closeSync(sync.fd)
      let immediate=true
      const called = new Promise((resolve,reject) => mkstemp(new URL('file:///tmp/phinbel-'),'buffer',(error,file)=>{
        if (error || immediate) reject(error ?? new Error('synchronous callback'))
        else resolve(file)
      }))
      immediate=false
      const cb=await called
      fs.writeSync(cb.fd,'second')
      fs.closeSync(cb.fd)
      const {path,handle}=await temp(Buffer.from(prefix),{encoding:'utf8'})
      await handle.writeFile('third\r\n\nend')
      const reader = handle.readLines({start:0,highWaterMark:1,autoClose:false})
      const lines = await collect(reader)
      const writable = handle.fd >= 0 && (await handle.stat()).size
      await handle[Symbol.asyncDispose]()
      const input=await open(sync.path,'r')
      const range = await collect(input.readLines({start:7,end:12,highWaterMark:1}))
      const b=openAsBlobSync(sync.path,{type:'text/plain'})
      const other=await openAsBlob(cb.path).then(blob=>blob.slice(1))
      fs.writeFileSync(sync.path,'overwritten')
      const names=[sync.path,cb.path.toString(),path.toString()]
      for(const name of names) fs.unlinkSync(name)
      return Response.json({
        api:[fs===require('fs'),fs.promises===p,require('node:fs/promises')===p,
          (await import('node:fs/promises')).mkstemp===temp,fs.mkstemp===mkstemp,
          fs.readFileSync===host.readFileSync,p.readFile===api.readFile,
          fs.globSync===host.globSync,p.mkdtempDisposable===api.mkdtempDisposable,
          handle instanceof api.FileHandle,reader instanceof Interface],
        names:[names.every(x=>/^\/tmp\/phinbel-[a-zA-Z0-9]{6}$/.test(x)),new Set(names).size,
          Buffer.isBuffer(cb.path),Buffer.isBuffer(path)],
        reading:[lines,writable,range,input.fd==null||input.fd===-1],
        blobs:[b.type,b instanceof Blob,other instanceof Blob,(await collect(b.textStream())).join(''),await other.text()],
      })
    }}
  `);
  const expected = {
    api: Array(11).fill(true),
    names: [true, 3, true, true],
    reading: [['third', '', 'end'], 11, ['🌐'], true],
    blobs: ['text/plain', true, true, 'first\r\n🌐\r\nlast', 'econd'],
  };
  assert.deepEqual(await run(code), expected);
  assert.deepEqual(await run(code, [], '2026-08-04'), expected);
});

test('Web Streams preserve host constructors, byte streams and cancel reasons on both Worker targets', async () => {
  const source = String.raw`
    import web,{ReadableStream,ReadableStreamTee as tee} from 'node:stream/web'
    export default {async fetch(){
      const values = []
      for(const clone of [false,true]) {
        const original={list:['before']}
        const stream=new ReadableStream({start(c){c.enqueue(original);c.close()}})
        const [a,b]=tee(stream,clone)
        const first=(await a.getReader().read()).value
        first.list[0]='after'
        const second=(await b.getReader().read()).value
        values.push([first===original,first===second,second.list[0]])
      }
      const [c,d]=tee(new ReadableStream({type:'bytes',start(c){c.enqueue(Uint8Array.of(4));c.close()}}),true)
      const one=await c.getReader({mode:'byob'}).read(new Uint8Array(1))
      one.value[0]=0
      const two=await d.getReader({mode:'byob'}).read(new Uint8Array(1))
      let cancelled
      const [l,r]=tee(new ReadableStream({cancel(reason){cancelled=reason}}),true)
      await Promise.all([r.cancel('right'),l.cancel('left')])
      const broken=tee(new ReadableStream({start(c){c.enqueue(()=>{})}}),true)
      const errors=await Promise.all(broken.map(s=>s.getReader().read().catch(e=>e.name)))
      return Response.json({
        same:[web===require('stream/web'),web.ReadableStreamTee===tee,ReadableStream===globalThis.ReadableStream],
        values,bytes:two.value[0],cancelled,errors
      })
    }}
  `;
  for (const nodeCompat of [false, true]) {
    const code = await bundle(source, { nodeCompat });
    if (!nodeCompat) assert.doesNotMatch(code, /from ['"]node:/);
    assert.deepEqual(await run(code, nodeCompat ? ['nodejs_compat'] : []), {
      same: [true, true, true],
      values: [
        [true, true, 'after'],
        [true, false, 'before'],
      ],
      bytes: 4,
      cancelled: ['left', 'right'],
      errors: ['DataCloneError', 'DataCloneError'],
    });
  }
});

test('filesystem calls create actual files with owner-only permissions and keep native APIs', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'phinbel-fs-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const prefix = join(root, 'δ-');
  assert.equal(fs.promises, promises);
  assert.equal(fs.readFileSync, native.readFileSync);
  assert.equal(promises.readFile, native.promises.readFile);
  for (const name of ['mkstemp', 'mkstempSync', 'openAsBlobSync'])
    if (native[name]) assert.equal(fs[name], native[name]);
  const temp = fs.mkstempSync(pathToFileURL(prefix));
  try {
    assert.ok(temp.path.startsWith(prefix));
    assert.match(temp.path.slice(prefix.length), /^[a-zA-Z0-9]{6}$/);
    if (process.platform !== 'win32') assert.equal(native.fstatSync(temp.fd).mode & 0o777, 0o600);
    native.writeSync(temp.fd, 'from Node');
    assert.equal(await fs.openAsBlobSync(temp.path).text(), 'from Node');
  } finally {
    native.closeSync(temp.fd);
  }
  const result = await promises.mkstemp(Buffer.from(prefix), 'hex');
  try {
    assert.ok(Buffer.isBuffer(result.path));
    await result.handle.writeFile('one\ntwo');
    assert.equal(native.readFileSync(result.path, 'utf8'), 'one\ntwo');
    const lines = result.handle.readLines({ autoClose: false, start: 0, highWaterMark: 1 });
    assert.deepEqual(await Array.fromAsync(lines), ['one', 'two']);
  } finally {
    await result.handle.close();
  }
  const fromHost = await native.promises.open(result.path);
  try {
    assert.equal(await fromHost.readFile('utf8'), 'one\ntwo');
  } finally {
    await fromHost.close();
  }
});

test('temporary files validate before creation, retry only collisions and keep encoded names usable', async () => {
  const code = await bundle(String.raw`
    import fs from 'fs'
    import p from 'node:fs/promises'
    export default {async fetch(){
      const errors=[]
      for(const call of [
        ()=>fs.mkstempSync('/tmp/u-','unknown'),()=>fs.mkstemp('/tmp/k-'),
        ()=>fs.mkstemp('/tmp/k\0-',()=>{}),()=>fs.mkstempSync(4),
        ()=>p.mkstemp(new URL('https://bad.test')),()=>p.mkstemp('/tmp/q-',false),
        ()=>fs.openAsBlobSync('/tmp/a',{type:1})
      ]) {
        try {await call()} catch(error){ errors.push(error.code) }
      }
      const before=fs.readdirSync('/tmp')
      const make=prefix=>new Promise((resolve,reject)=>fs.mkstemp(prefix,(error,r)=>error?reject(error):resolve(r)))
      const missing='/tmp/missing/file-'
      for(const call of [()=>fs.mkstempSync(missing),()=>make(missing),()=>p.mkstemp(missing)]) {
        try {await call()} catch(error){ errors.push(error.code) }
      }
      let calls=0
      Object.defineProperty(crypto,'getRandomValues',{configurable:true,value:bytes=>bytes.fill(calls++ % 2)})
      fs.writeFileSync('/tmp/a-aaaaaa','untouched')
      const a=fs.mkstempSync('/tmp/a-')
      fs.closeSync(a.fd)
      fs.writeFileSync('/tmp/b-aaaaaa','untouched')
      const b=await make('/tmp/b-')
      fs.closeSync(b.fd)
      return Response.json({before,errors,calls,a:a.path,b:b.path,original:fs.readFileSync('/tmp/a-aaaaaa','utf8')})
    }}
  `);
  const result = await run(code);
  assert.deepEqual(result, {
    before: [],
    errors: [
      'ERR_INVALID_ARG_VALUE',
      'ERR_INVALID_ARG_TYPE',
      'ERR_INVALID_ARG_VALUE',
      'ERR_INVALID_ARG_TYPE',
      'ERR_INVALID_URL_SCHEME',
      'ERR_INVALID_ARG_TYPE',
      'ERR_INVALID_ARG_TYPE',
      'ENOENT',
      'ENOENT',
      'ENOENT',
    ],
    calls: 4,
    a: '/tmp/a-bbbbbb',
    b: '/tmp/b-bbbbbb',
    original: 'untouched',
  });
});

test('Utf8Stream batches writes, drops overflows, flushes, reopens and discards on destroy', async () => {
  const code = await bundle(String.raw`
    import fs,{Utf8Stream} from 'node:fs'
    const {once}=process.getBuiltinModule('node:events')
    export default {async fetch(){
      const out={}
      const path='/tmp/writer/sub/log'
      const writer=new Utf8Stream({dest:path,mkdir:true,sync:true,append:false,minLength:5,maxLength:7})
      const events=[]
      for(const event of ['ready','write','drop','finish','close'])writer.on(event,v=>events.push([event,v]))
      const done=once(writer,'close')
      writer.write('🌐')
      writer.write('dropme')
      const before=fs.readFileSync(path,'utf8')
      writer.write('日本語')
      const immediate=fs.readFileSync(path,'utf8')
      writer.write('!')
      writer.flushSync()
      writer.end()
      await done
      out.sync=[before,immediate,fs.readFileSync(path,'utf8'),events,writer instanceof fs.Utf8Stream,writer.file]
      const asyncWriter=new Utf8Stream({dest:path,contentMode:'buffer',minLength:8})
      const closed=once(asyncWriter,'close')
      asyncWriter.write(new Uint8Array([32,65]))
      asyncWriter.write(new DataView(Uint8Array.of(9,66,67,8).buffer,1,2))
      await new Promise((r,j)=>asyncWriter.flush(e=>e?j(e):r()))
      const flushed=fs.readFileSync(path,'utf8')
      const ready=once(asyncWriter,'ready')
      asyncWriter.reopen('/tmp/another')
      await ready
      asyncWriter.write(Buffer.from('next'))
      asyncWriter.end()
      await closed
      out.async=[flushed,fs.readFileSync('/tmp/another','utf8')]
      const doomed=new Utf8Stream({dest:path,minLength:50})
      const destroyed=once(doomed,'close')
      doomed.write('not written')
      doomed.destroy()
      await destroyed
      out.destroyed=fs.readFileSync(path,'utf8')
      return Response.json(out)
    }}
  `);
  assert.deepEqual(await run(code), {
    sync: [
      '',
      '🌐日本語',
      '🌐日本語!',
      [
        ['drop', 'dropme'],
        ['write', 13],
        ['ready', null],
        ['finish', null],
        ['close', null],
      ],
      true,
      '/tmp/writer/sub/log',
    ],
    async: ['🌐日本語! ABC', 'next'],
    destroyed: '🌐日本語! ABC',
  });
  if (native.Utf8Stream) assert.equal(fs.Utf8Stream, native.Utf8Stream);
});

test('named imports keep unrelated filesystem, text and stream helpers out of the bundle', async () => {
  const code = await bundle(
    "export {readFileSync} from 'fs'; export {readFile} from 'node:fs/promises'; export {TextDecoderStream} from 'stream/web'",
  );
  assert.match(code, /from ['"]node:fs['"]/);
  assert.match(code, /from ['"]node:fs\/promises['"]/);
  assert.match(code, /from ['"]node:stream\/web['"]/);
  assert.doesNotMatch(
    code,
    /Utf8Stream|textStream|ReadableStreamTee|structuredClone|crlfDelay|getRandomValues|node:events|node:buffer/,
  );
  for (const options of [{}, { nodeCompat: false }, { nodeCompat: true }]) {
    const blobs = await bundle("export {Blob, File} from 'node:buffer'", options);
    assert.doesNotMatch(blobs, /phinbel-buffer|node:buffer|base64-js|Buffer\.alloc|buffer-api\.js/);
  }
  const temp = await bundle("export {mkstempSync} from 'node:fs'");
  assert.match(temp, /getRandomValues/);
  assert.doesNotMatch(temp, /Utf8Stream|textStream|crlfDelay|node:events|node:fs\/promises/);
});

test('unhinted readLines shares the readline constructor and honors options, cancellation and failures', async () => {
  const code = await bundle(
    String.raw`
    import {open,writeFile} from 'node:fs/promises'
    import {Interface} from 'node:readline'
    export default {async fetch(){
      const file='/tmp/lines'
      await writeFile(file,'🌐\r\none\ntwo\nthree\n')
      const early=[]
      for(const autoClose of [true,false]){
        const handle=await open(file)
        const input=handle.readLines({autoClose,highWaterMark:1,emitClose:false})
        for await(const line of input) {
          early.push(line)
          break
        }
        early.push(input instanceof Interface,input.closed)
        if(autoClose) {
          if(handle.fd!=null && handle.fd!==-1) await new Promise(done=>handle.once('close',done))
          early.push(handle.fd==null||handle.fd===-1)
        } else {
          early.push((await handle.stat()).size)
          await handle.close()
        }
      }
      const handle=await open(file)
      const errors=[]
      try{handle.readLines({start:-1})}catch(e){errors.push(e.code)}
      const hex=[]
      for await(const line of handle.readLines({encoding:'hex',start:0,end:3,highWaterMark:1,autoClose:false}))hex.push(line)
      await handle.close()
      try{handle.readLines()}catch(e){errors.push(e.code)}
      const another=await open(file)
      try {
        for await(const line of another.readLines({signal:AbortSignal.abort()}))errors.push(line)
      } catch(error) {errors.push(error.code)}
      finally {await another.close()}
      return Response.json({early,errors,hex})
    }}
  `,
    {},
  );
  assert.deepEqual(await run(code), {
    early: ['🌐', true, true, true, '🌐', true, true, 20],
    errors: ['ERR_OUT_OF_RANGE', 'EBADF', 'ABORT_ERR'],
    hex: ['f09f8c90'],
  });
});

test('Utf8Stream handles short writes and retries without splitting UTF-8 or leaving a producer paused', async () => {
  const writes = [],
    retries = [];
  let busy = true;
  const sink = {
    write(_fd, bytes, cb) {
      if (busy) {
        busy = false;
        return cb(Object.assign(new Error('busy'), { code: 'EBUSY' }));
      }
      const len = Math.min(4095, bytes.length);
      writes.push(bytes.subarray(0, len));
      cb(null, len);
    },
  };
  const writer = new Utf8Stream({
    fd: 1,
    fs: sink,
    minLength: 16,
    maxWrite: 32,
    retryEAGAIN(e, n, remaining) {
      retries.push([e.code, n, remaining]);
      return true;
    },
  });
  const text = '🌐'.repeat(8300);
  const drained = once(writer, 'drain');
  assert.equal(writer.write(text), false);
  writer.write('end');
  await drained;
  assert.equal(Buffer.concat(writes).toString(), text);
  assert.deepEqual(retries, [['EBUSY', Buffer.byteLength(text), 3]]);
  const closed = once(writer, 'close');
  writer.end();
  await closed;
  assert.equal(Buffer.concat(writes).toString(), text + 'end');
  assert.throws(() => writer.write('late'), { code: 'ERR_INVALID_STATE' });
});

test('Utf8Stream reports write errors, throws on a failed synchronous flush and validates options', async () => {
  const failure = Object.assign(new Error('full'), { code: 'ENOSPC' });
  const sink = {
    writeSync() {
      throw failure;
    },
  };
  const sync = new Utf8Stream({ fd: 1, fs: sink, sync: true });
  const error = once(sync, 'error');
  sync.write('no space');
  assert.deepEqual(await error, [failure]);
  const buffered = new Utf8Stream({ fd: 1, fs: sink, sync: true, minLength: 32 });
  buffered.write('pending');
  assert.throws(() => buffered.flushSync(), failure);
  buffered.destroy();
  for (const [options, code] of [
    [{}, 'ERR_INVALID_ARG_TYPE'],
    [{ fd: 1, contentMode: 'utf16' }, 'ERR_INVALID_ARG_VALUE'],
    [{ fd: 1, minLength: 4, maxWrite: 4 }, 'ERR_INVALID_ARG_VALUE'],
    [{ fd: 1, maxLength: -1 }, 'ERR_OUT_OF_RANGE'],
    [{ fd: 1, sync: 'yes' }, 'ERR_INVALID_ARG_TYPE'],
  ])
    assert.throws(() => new Utf8Stream(options), { code });
});

test('flushSync writes only queued data while an async write is pending, like Node', async () => {
  for (const Writer of [native.Utf8Stream, Utf8Stream]) {
    const writes = [];
    let release;
    const writer = new Writer({
      fd: 1,
      fs: {
        write(_fd, data, ...args) {
          writes.push('start ' + data);
          release = () => args.at(-1)(null, Buffer.byteLength(data));
        },
        writeSync(_fd, data) {
          writes.push('sync ' + data);
          return Buffer.byteLength(data);
        },
        fsyncSync() {
          writes.push('sync file');
        },
        fsync(_fd, done) {
          done(null);
        },
      },
    });
    await once(writer, 'ready');
    writer.write('first');
    writer.write('second');
    writer.flushSync();
    assert.deepEqual(writes, ['start first', 'sync second', 'sync file']);
    const closed = once(writer, 'close');
    writer.end();
    release();
    await closed;
    assert.equal(writes.length, 3);
  }
});

test('openAsBlob throws on invalid paths or options before returning a promise, like Node', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'phinbel-blob-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  // Node 24.10 reports ERR_INVALID_ARG_VALUE for a missing file. Newer
  // versions report ENOENT. All three throw synchronously.
  assert.throws(
    () => native.openAsBlob(join(root, 'missing')),
    (e) => ['ERR_INVALID_ARG_VALUE', 'ENOENT'].includes(e.code),
  );
  assert.throws(() => native.openAsBlob(import.meta.filename, { type: 42 }), {
    code: 'ERR_INVALID_ARG_TYPE',
  });
  const code = await bundle(String.raw`
    import {openAsBlob,writeFileSync} from 'fs'
    export default {async fetch(){
      writeFileSync('/tmp/existing','ok')
      const outcomes=[]
      for (const [path, options] of [['/tmp/missing'],['/tmp/existing',{type:42}],['/tmp/existing']]){
        let result
        try {result=openAsBlob(path,options)}
        catch(error){outcomes.push(['throw',error.code]); continue}
        outcomes.push(await result.then(async blob=>['promise',await blob.text()],error=>['reject',error.code]))
      }
      return Response.json(outcomes)
    }}
  `);
  assert.deepEqual(await run(code), [
    ['throw', 'ENOENT'],
    ['throw', 'ERR_INVALID_ARG_TYPE'],
    ['promise', 'ok'],
  ]);
});
