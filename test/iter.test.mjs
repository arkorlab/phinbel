import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { Readable, Writable } from 'node:stream';
import { finished } from 'node:stream/promises';
import test from 'node:test';
import * as zlib from 'node:zlib';

import { build } from 'esbuild';
import phinbel, { createResolver, defaultRegistry } from 'phinbel';

import compression, * as iter from '../dist/adapters/zlib/iter-index.js';
import streams, {
  Broadcast,
  Share,
  Stream,
  SyncShare,
  array,
  arrayBuffer,
  arrayBufferSync,
  arraySync,
  broadcast,
  bytes,
  bytesSync,
  dump,
  dumpSync,
  duplex,
  from,
  fromReadable,
  fromSync,
  fromWritable,
  merge,
  ondrain,
  pipeTo,
  pipeToSync,
  pull,
  pullSync,
  push,
  share,
  shareSync,
  tap,
  tapSync,
  text,
  textSync,
  toAsyncStreamable,
  toReadable,
  toReadableSync,
  toStreamable,
  toWritable,
} from '../dist/adapters/zlib/streams-index.js';
import { request } from './workerd.mjs';

const encode = (value) => new TextEncoder().encode(value);
const decode = (value) => new TextDecoder().decode(value);
const hello = 'hello ZIP 🍵';

test('iterable runtime rules are independent and preserve unrelated subpaths, exclusions, shims and audit mode', () => {
  const importer = import.meta.filename;
  const path = (name) => join(import.meta.dirname, '../dist/adapters/zlib/' + name + '.js');
  for (const [key, file] of [
    ['zlib/iter', 'iter'],
    ['stream/iter', 'streams'],
  ]) {
    const rule = 'node:' + key;
    assert.ok(defaultRegistry.builtins.includes(rule));
    for (const source of [rule, key]) {
      const resolver = createResolver({ registry: { builtins: [rule] } });
      assert.equal(resolver.resolve(source, importer), path(file + '-index'));
      assert.equal(resolver.resolve('node:zlib', importer), undefined);
      assert.equal(resolver.resolve(source, importer, importer), undefined);
      assert.equal(resolver.resolve(source + '/subpath', importer), undefined);
      assert.equal(resolver.resolve(source, importer, 'virtual:shim'), undefined);
      assert.equal(createResolver({ exclude: [source] }).resolve(source, importer), undefined);
      assert.equal(createResolver({ registry: false }).resolve(source, importer), undefined);
      assert.equal(
        createResolver({ nodeCompat: true }).resolve(source, importer),
        path('native-' + file),
      );
      const rows = [];
      const audit = createResolver({
        nodeCompat: true,
        mode: 'audit',
        onFinding: (row) => rows.push(row),
      });
      assert.equal(audit.resolve(source, importer), undefined);
      assert.equal(rows.length, 1);
      assert.equal(rows[0].replacement, path('native-' + file));
      assert.equal(rows[0].version, 'builtin');
      assert.throws(() => createResolver({ overrides: { [source]: 'other' } }));
    }
  }
  for (const source of [
    'node:stream',
    'stream',
    'node:fs',
    'node:stream/consumers',
    'stream/promises',
    'node:buffer',
  ])
    assert.equal(
      createResolver({
        nodeCompat: true,
        registry: { builtins: ['node:zlib/iter', 'node:stream/iter'] },
      }).resolve(source, importer),
      undefined,
    );
});

test('iterable transforms round-trip with the native codecs and accept empty and fragmented input', async () => {
  const content = Buffer.from(hello.repeat(5000));
  for (const [name, encodeNative, decodeNative] of [
    ['Gzip', zlib.gzipSync, zlib.gunzipSync],
    ['Deflate', zlib.deflateSync, zlib.inflateSync],
    ['Brotli', zlib.brotliCompressSync, zlib.brotliDecompressSync],
    ['Zstd', zlib.zstdCompressSync, zlib.zstdDecompressSync],
  ]) {
    const compress = iter['compress' + name],
      decompress = iter['decompress' + name];
    const syncCompress = iter['compress' + name + 'Sync'],
      syncDecompress = iter['decompress' + name + 'Sync'];
    assert.equal(compression['compress' + name], compress);
    for (const data of [content, Buffer.alloc(0)]) {
      const input = [data.subarray(0, 3), data.subarray(3)];
      const compressed = bytesSync(pullSync(input, syncCompress({ chunkSize: 512 })));
      assert.deepEqual(decodeNative(compressed), data);
      assert.deepEqual(decodeNative(await bytes(pull(from(input), compress()))), data);
      const encoded = encodeNative(data);
      const parts = [encoded.subarray(0, 1), encoded.subarray(1, 7), encoded.subarray(7)];
      assert.deepEqual(Buffer.from(bytesSync(pullSync(parts, syncDecompress()))), data);
      assert.deepEqual(Buffer.from(await bytes(pull(parts, decompress()))), data);
    }
    assert.throws(() => syncCompress({ chunkSize: 0 }), { code: 'ERR_OUT_OF_RANGE' });
    assert.throws(() => bytesSync(pullSync(encode('invalid'), syncDecompress())));
    await assert.rejects(bytes(pull(encode('invalid'), decompress())));
  }
});

// Older Node 24 releases do not expose the modules, even with a flag.
if (process.allowedNodeEnvironmentFlags.has('--experimental-stream-iter')) {
  test('Node and Worker iterators accept each other’s transform objects', () => {
    execFileSync(
      process.execPath,
      [
        '--experimental-stream-iter',
        '--input-type=module',
        '--no-warnings',
        '-e',
        `
      import assert from 'node:assert/strict'
      import * as node from 'node:stream/iter'
      import * as codecs from 'node:zlib/iter'
      import worker from '../dist/adapters/zlib/streams-index.js'
      import iter from '../dist/adapters/zlib/iter-index.js'
      for (const api of [node, worker]) {
        const full='a'.repeat(16384)
        const {writer,readable}=api.push({budget:full.length,backpressure:'unbounded'})
        assert.equal(writer.writeSync(full),true)
        assert.equal(writer.writeSync('b'),false)
        assert.throws(()=>api.pipeToSync(api.fromSync('b'),writer,{preventFail:true}),{code:'ERR_OUT_OF_RANGE'})
        const pending=writer.write('b')
        const reading=api.text(readable)
        await pending
        assert.equal(await writer.end(),full.length+1)
        assert.equal(await reading,full+'b')
      }
      const data='ZIP 🍵'.repeat(500)
      for (const name of ['Gzip','Deflate','Brotli','Zstd']) {
        for(const [stream,encoder,decoder] of [[worker,codecs,iter],[node,iter,codecs]]){
          const encoded=stream.pull(stream.from(data),encoder['compress'+name]())
          assert.equal(await stream.text(stream.pull(encoded,decoder['decompress'+name]())),data)
          const sync=stream.pullSync(stream.fromSync(data),encoder['compress'+name+'Sync']())
          assert.equal(stream.textSync(stream.pullSync(sync,decoder['decompress'+name+'Sync']())),data)
        }
      }
    `,
      ],
      { cwd: import.meta.dirname },
    );
  });
}

test('consumers normalize raw bytes, offsets, streamable protocols and nested sources', async () => {
  for (const [key, value] of Object.entries(Stream)) assert.equal(value, streams[key], key);
  assert.equal(toAsyncStreamable, Symbol.for('Stream.toAsyncStreamable'));
  const custom = {
    *[Symbol.iterator]() {
      yield 'ignored';
    },
    [toStreamable]() {
      return 'sync';
    },
    async [toAsyncStreamable]() {
      return 'async';
    },
  };
  assert.equal(textSync(custom), 'sync');
  assert.equal(await text(custom), 'async');
  const raw = encode('x' + hello + 'y');
  const data = new DataView(raw.buffer, raw.byteOffset + 1, raw.length - 2);
  const source = from(data);
  assert.equal(from(source), source);
  assert.equal(await text(source), hello);
  assert.equal(textSync(data), hello);
  assert.equal(await text(raw.subarray(1, -1)), hello);
  assert.equal(decode(arrayBufferSync(fromSync(data))), hello);
  assert.equal(decode(await arrayBuffer(data)), hello);
  assert.equal(
    arraySync(['hi', encode('!')])
      .map(decode)
      .join(''),
    'hi!',
  );
  assert.equal((await array([['he', 'llo'], encode(' ZIP 🍵')])).map(decode).join(''), hello);
  const seen = [];
  assert.equal(
    await text(
      pull(
        hello,
        tap((chunks) => seen.push(chunks === null)),
      ),
    ),
    hello,
  );
  assert.deepEqual(seen, [false, true]);
  let flushed = false;
  dumpSync(
    pullSync(
      hello,
      tapSync((chunks) => {
        if (chunks === null) flushed = true;
      }),
    ),
  );
  assert.ok(flushed);
  assert.equal(await dump(from(hello)), undefined);
  const limit = { limit: hello.length };
  const error = { code: 'ERR_OUT_OF_RANGE' };
  for (const fn of [bytesSync, arrayBufferSync, textSync, arraySync, dumpSync])
    assert.throws(() => fn(hello, limit), error);
  for (const fn of [bytes, arrayBuffer, text, array, dump])
    await assert.rejects(fn(hello, limit), error);
  const signal = AbortSignal.abort(new Error('stopped'));
  await assert.rejects(bytes(pull(hello, iter.compressGzip(), { signal })), /stopped/);
  await assert.rejects(dump(from(hello), { signal }), /stopped/);
});

test('writes batches, supports synchronous fast paths, and surfaces incomplete closes', async () => {
  const writes = [];
  let closed = 0;
  const writer = {
    writeSync(chunk) {
      writes.push(decode(chunk));
      return true;
    },
    writevSync(chunks) {
      writes.push(chunks.map(decode).join('+'));
      return true;
    },
    endSync() {
      closed++;
      return 3;
    },
  };
  assert.equal(pipeToSync([encode('a'), encode('bc')], writer), 3);
  assert.deepEqual(writes, ['a+bc']);
  assert.equal(pipeToSync(encode('d'), writer, { preventClose: true }), 1);
  assert.equal(closed, 1);
  let failed = 0;
  const blocked = {
    ...writer,
    endSync: () => -1,
    fail() {
      failed++;
    },
  };
  assert.throws(() => pipeToSync('e', blocked), { code: 'ERR_INVALID_STATE' });
  assert.equal(failed, 0);
  assert.throws(() => pipeToSync('f', blocked, { failOnIncompleteClose: true }), {
    code: 'ERR_INVALID_STATE',
  });
  assert.equal(failed, 1);
  const sink = {
    writeSync: () => false,
    async write(data) {
      writes.push(decode(data));
    },
    async end() {
      closed++;
    },
    fail() {
      failed++;
    },
  };
  assert.equal(await pipeTo(encode(hello), sink), encode(hello).length);
  assert.equal(writes.at(-1), hello);
  assert.equal(closed, 2);
  const signal = AbortSignal.abort(new Error('cancel'));
  await assert.rejects(pipeTo(hello, sink, { signal }), /cancel/);
  assert.equal(failed, 2);
  await assert.rejects(pipeTo(hello, sink, { signal, preventFail: true }), /cancel/);
  assert.equal(failed, 2);
});

test('push applies byte budgets, drain notifications, pending writes and drop policies', async () => {
  const { writer, readable } = push({ budget: 4 });
  assert.equal(from(readable), readable);
  assert.equal(writer.canWrite, true);
  assert.equal(writer.writeSync('🍵'), true);
  assert.equal(writer.canWrite, false);
  assert.equal(writer.writeSync(''), true);
  assert.equal(writer.writeSync('extra'), false);
  const drain = ondrain(writer);
  const pending = writer.writev(['a', 'b']);
  await assert.rejects(writer.write('too many'), { code: 'ERR_INVALID_STATE' });
  const reader = readable[Symbol.asyncIterator]();
  assert.equal((await reader.next()).value.map(decode).join(''), '🍵');
  await pending;
  assert.equal(await drain, true);
  assert.equal(writer.endSync(), -1);
  const finished = writer.end();
  assert.equal(writer.end(), finished);
  assert.equal(ondrain(writer), null);
  assert.equal(writer.canWrite, null);
  assert.equal((await reader.next()).value.map(decode).join(''), 'ab');
  assert.equal((await reader.next()).done, true);
  assert.equal(await finished, 6);
  assert.equal(writer.endSync(), 6);
  assert.equal(writer.writeSync('closed'), false);
  for (const [backpressure, value] of [
    ['drop-newest', 'abc'],
    ['drop-oldest', 'xyz'],
  ]) {
    const pair = push({ budget: 3, backpressure });
    assert.equal(pair.writer.writeSync('abc'), true);
    assert.equal(pair.writer.writeSync('xyz'), true);
    const end = pair.writer.end();
    assert.equal(await text(pair.readable), value);
    assert.equal(await end, 6);
  }
  const unbounded = push({ budget: 1, backpressure: 'unbounded' });
  const queued = Promise.all(['a', 'b', 'c'].map((c) => unbounded.writer.write(c)));
  const end = unbounded.writer.end();
  assert.equal(await text(unbounded.readable), 'abc');
  await queued;
  assert.equal(await end, 3);
  assert.throws(() => push({ budget: 0 }), { code: 'ERR_OUT_OF_RANGE' });
});

test('pending writes and end observe abort or early reader exit', async () => {
  const signal = new AbortController();
  const { writer, readable } = push({ budget: 1, signal: signal.signal });
  await writer.write('a');
  const op = new AbortController();
  const pending = writer.write('b', { signal: op.signal });
  op.abort(new Error('skip write'));
  await assert.rejects(pending, /skip write/);
  const end = writer.end();
  signal.abort(new Error('aborted'));
  await assert.rejects(end, /aborted/);
  await assert.rejects(text(readable), /aborted/);
  const pair = push({ budget: 1 });
  await pair.writer.write('a');
  const blocked = pair.writer.write('b');
  for await (const _batch of pair.readable) break;
  await blocked;
  await assert.rejects(pair.writer.end(), { code: 'ERR_INVALID_STATE' });
});

test('duplex, merge, broadcast and share interoperate with pull pipelines', async () => {
  const [a, b] = duplex();
  const echo = (async () => {
    for await (const chunks of b.readable) await b.writer.writev(chunks);
    await b.close();
  })();
  await a.writer.write(hello);
  await a.close();
  assert.equal(await text(a.readable), hello);
  await echo;
  assert.deepEqual((await text(merge('a', fromSync('b'), from('c')))).split('').sort(), [
    'a',
    'b',
    'c',
  ]);
  const { writer, broadcast: channel } = broadcast();
  const subscribers = [channel.push(), channel.push()];
  assert.equal(channel.consumerCount, 2);
  const copies = Promise.all(subscribers.map((source) => text(source)));
  await writer.write(hello);
  await writer.end();
  assert.deepEqual(await copies, [hello, hello]);
  const shared = share(from(['ab', 'cd']));
  const s1 = shared.pull(),
    s2 = shared.pull();
  assert.deepEqual(await Promise.all([text(s1), text(s2)]), ['abcd', 'abcd']);
  const sync = shareSync(fromSync('sync'));
  const [x, y] = [sync.pull(), sync.pull()];
  assert.equal(textSync(x), 'sync');
  assert.equal(textSync(y), 'sync');
});

test('unbounded only lifts the limit on pending async writes, including broadcast', async () => {
  for (const make of [push, broadcast]) {
    const { writer, readable, broadcast: channel } = make({ budget: 1, backpressure: 'unbounded' });
    const source = readable ?? channel.push();
    assert.equal(writer.writeSync('a'), true);
    assert.equal(writer.canWrite, false);
    assert.equal(writer.writeSync('b'), false);
    assert.throws(() => pipeToSync('b', writer, { preventFail: true, preventClose: true }), {
      code: 'ERR_OUT_OF_RANGE',
    });
    const pending = Promise.all([writer.write('b'), writer.write('c')]);
    const finished = writer.end();
    assert.equal(await text(source), 'abc');
    await pending;
    assert.equal(await finished, 3);
  }
});

test('broadcast releases bytes only after the slowest subscriber has advanced or detached', async () => {
  const { writer, broadcast: channel } = broadcast({ budget: 3 });
  const first = channel.push()[Symbol.asyncIterator]();
  const second = channel.push()[Symbol.asyncIterator]();
  assert.equal(writer.writevSync(['a', 'bc']), true);
  assert.equal(writer.writeSync('d'), false);
  const wait = ondrain(writer);
  const pending = writer.write('d');
  assert.deepEqual((await first.next()).value.map(decode), ['a', 'bc']);
  assert.equal(writer.canWrite, false);
  await second.return();
  await pending;
  assert.equal(await wait, true);
  const late = channel.push();
  const finish = writer.end();
  assert.equal(decode((await first.next()).value[0]), 'd');
  assert.equal((await first.next()).done, true);
  assert.equal(await text(late), 'd');
  assert.equal(await finish, 4);
  assert.equal(channel.consumerCount, 0);
  const { broadcast: supplied } = Broadcast.from(from('auto'));
  assert.equal(await text(supplied.push()), 'auto');
  assert.equal(Broadcast.from({ [streams.broadcastProtocol]: () => supplied }), supplied);
  const cancelled = broadcast();
  const reading = text(cancelled.broadcast.push());
  const reason = new Error('stop');
  cancelled.broadcast.cancel(reason);
  await assert.rejects(reading, (error) => error === reason);
});

test('sharing enforces byte budgets, detaches failed readers and retains the source', async () => {
  for (const backpressure of ['unbounded', 'drop-newest'])
    assert.throws(() => shareSync('a', { backpressure }), { code: 'ERR_INVALID_ARG_VALUE' });
  for (const sync of [true, false]) {
    const make = sync ? SyncShare.fromSync : Share.from;
    const read = sync ? textSync : text;
    const shared = make(['€', 'last'], { budget: 3 });
    const a = shared.pull(),
      b = shared.pull();
    const blocked = { code: 'ERR_OUT_OF_RANGE' };
    if (sync) assert.throws(() => read(a), blocked);
    else await assert.rejects(read(a), blocked);
    assert.equal(shared.consumerCount, 1);
    assert.equal(await read(b), '€last');
    assert.equal(shared.consumerCount, 0);
    const evict = make([[encode('12'), encode('34'), encode('56')]], {
      budget: 3,
      backpressure: 'drop-oldest',
    });
    const fast = evict.pull(),
      slow = evict.pull();
    assert.equal(await read(fast), '123456');
    assert.equal(await read(slow), '56');
    const reason = new Error('cancel');
    const group = make('before');
    const consumer = group.pull();
    group.cancel(reason);
    if (sync)
      assert.throws(
        () => read(consumer),
        (e) => e === reason,
      );
    else await assert.rejects(read(consumer), (e) => e === reason);
  }
  const shared = share(['a', 'b', 'c'], { budget: 1, backpressure: 'unbounded' });
  const fast = shared.pull()[Symbol.asyncIterator](),
    slow = shared.pull()[Symbol.asyncIterator]();
  assert.equal(decode((await fast.next()).value[0]), 'a');
  const wait = fast.next();
  assert.equal(decode((await slow.next()).value[0]), 'a');
  assert.equal(decode((await wait).value[0]), 'b');
  await fast.return();
  await slow.return();
  assert.equal(await text(shared.pull()), 'bc');
});

test('classic Node streams bridge to batched iterables in both directions', async () => {
  const readable = Readable.from(['abc', Buffer.from('123')]);
  assert.equal(fromReadable(readable), fromReadable(readable));
  assert.equal(await text(fromReadable(readable)), 'abc123');
  for (const source of [toReadable(from(hello)), toReadableSync(fromSync(hello))]) {
    assert.equal(source.readableObjectMode, false);
    assert.equal(Buffer.concat(await Array.fromAsync(source)).toString(), hello);
  }
  const output = [];
  const sink = new Writable({
    write(chunk, _encoding, callback) {
      output.push(chunk);
      callback();
    },
  });
  const writer = fromWritable(sink);
  assert.equal(writer, fromWritable(sink));
  assert.equal(await pipeTo(hello, writer), encode(hello).length);
  assert.equal(Buffer.concat(output).toString(), hello);
  assert.equal(writer.canWrite, null);
  const pair = push();
  const target = toWritable(pair.writer);
  const result = text(pair.readable);
  target.cork();
  target.write('hi');
  target.write('!');
  target.uncork();
  target.end();
  await finished(target);
  assert.equal(await result, 'hi!');
});

test('classic writers defer to the actual high-water mark and count dropped bytes', async () => {
  for (const backpressure of ['strict', 'unbounded', 'drop-newest']) {
    for (const highWaterMark of [1, 64]) {
      const chunks = [];
      const sink = new Writable({
        highWaterMark,
        write(chunk, _, callback) {
          chunks.push(chunk.toString());
          setImmediate(callback);
        },
      });
      const writer = fromWritable(sink, { backpressure });
      const writes = ['a', 'b', 'c', 'd'].map((value) => writer.write(value));
      const full = highWaterMark === 1;
      assert.equal(writer.canWrite, !full);
      const results = await Promise.allSettled(writes);
      const strict = full && backpressure === 'strict';
      assert.deepEqual(
        results.filter((r) => r.status === 'rejected').map((r) => r.reason.code),
        strict ? ['ERR_INVALID_STATE', 'ERR_INVALID_STATE'] : [],
      );
      assert.equal(await writer.end(), strict ? 2 : 4);
      assert.equal(
        chunks.join(''),
        strict ? 'ab' : full && backpressure === 'drop-newest' ? 'a' : 'abcd',
      );
      assert.equal(sink.listenerCount('drain'), 0);
    }
  }
});

test('classic writers cancel queued writes and settle drains, pending ends and errors', async () => {
  const output = [];
  let release;
  const sink = new Writable({
    highWaterMark: 1,
    write(chunk, _, done) {
      output.push(chunk.toString());
      release = done;
    },
  });
  const writer = fromWritable(sink);
  await writer.write('a');
  const controller = new AbortController();
  const blocked = writer.writev(['b', 'c'], { signal: controller.signal });
  controller.abort(new Error('skip'));
  await assert.rejects(blocked, /skip/);
  const drain = ondrain(writer);
  release();
  assert.equal(await drain, true);
  await writer.write('x');
  const pending = writer.write('y');
  const end = writer.end();
  assert.equal(writer.canWrite, null);
  release();
  await pending;
  release();
  assert.equal(await end, 3);
  assert.deepEqual(output, ['a', 'x', 'y']);

  const broken = fromWritable(
    new Writable({
      highWaterMark: 1,
      write(_chunk, _, done) {
        setImmediate(() => done(new Error('sink failed')));
      },
    }),
  );
  await broken.write('x');
  const second = broken.write('y');
  await Promise.all([
    assert.rejects(second, /sink failed/),
    assert.rejects(broken.end(), /sink failed/),
  ]);
  assert.equal(broken.canWrite, null);
  await assert.rejects(broken.write('z'), /sink failed/);
  assert.throws(() => fromWritable({ write() {} }), { code: 'ERR_INVALID_ARG_TYPE' });
});

test('classic writers feed broadcast consumers on both plain and Node-compatible Workers', async () => {
  for (const nodeCompat of [false, true]) {
    const result = await build({
      stdin: {
        resolveDir: process.cwd(),
        contents: `
        import {broadcast,fromWritable,toWritable,text} from 'node:stream/iter'
        export default {async fetch() {
          const {writer,broadcast:channel}=broadcast({budget:1})
          const input=fromWritable(toWritable(writer),{backpressure:'drop-newest'})
          const both=Promise.all([text(channel.push()),text(channel.push())])
          await Promise.all(['a','b','c','d'].map(chunk=>input.write(chunk)))
          return Response.json([await input.end(), ...await both, channel.consumerCount])
        }}
      `,
      },
      format: 'esm',
      platform: 'browser',
      write: false,
      bundle: true,
      plugins: [phinbel.esbuild({ nodeCompat })],
    });
    assert.deepEqual(
      await request(result.outputFiles[0].text, nodeCompat ? ['nodejs_compat'] : []),
      { status: 200, body: '[4,"abcd","abcd",0]' },
    );
  }
});
