import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import test from 'node:test';
import * as native from 'node:zlib';

import { build } from 'esbuild';
import phinbel from 'phinbel';

import zlib, {
  createZipArchive,
  createZipArchiveSync,
  getMaxZipContentSize,
  setMaxZipContentSize,
  ZipBuffer,
  ZipEntry,
  ZipFile,
  zipFiles,
} from '../dist/adapters/zlib/index.js';
import { config, request } from './workerd.mjs';

const modified = new Date('2024-01-02T03:04:05.000Z');
const payload = Buffer.from('test '.repeat(90));
const sync = (entries, options) => Buffer.concat([...createZipArchiveSync(entries, options)]);
const collect = async (source) => Buffer.concat(await Array.fromAsync(source));

// Node 26.15.1 createZipArchive([deflate, streaming store, Zstandard, symlink]).
// Keep the independent reader test active on the Node 24 CI runners.
const fixture = Buffer.from(
  'UEsDBBQAAAgIAIJgIlj6FgMfDAAAAMIBAAANAAkAbGliL+aXpeacrOiqnlVUBQABJX2TZStJLS5RKBklhi4BAFBLAwQtAAgIAACCYCJYAAAAAP//////////BgAdAHJlcG9ydAEAEAAAAAAAAAAAAAAAAAAAAAAAVVQFAAElfZNlb25ldHdvUEsHCEWBEYwGAAAAAAAAAAYAAAAAAAAAUEsDBD8AAAhdAIJgIlj6FgMfFgAAAMIBAAAEAAkAenN0ZFVUBQABJX2TZSi1L/1gwgBlAAAodGVzdCABALpQixZQSwMEFAAACAAAgmAiWFFCKtYNAAAADQAAAAQACQBsaW5rVVQFAAElfZNlbGliL+aXpeacrOiqnlBLAQIUAxQAAAgIAIJgIlj6FgMfDAAAAMIBAAANAAkABQAAAAAAAACggQAAAABsaWIv5pel5pys6KqeVVQFAAElfZNlZW50cnlQSwECLQMtAAgIAACCYCJYRYERjAYAAAAGAAAABgAJAAUAAAAAAAAAoIFAAAAAcmVwb3J0VVQFAAElfZNlZW50cnlQSwECPwM/AAAIXQCCYCJY+hYDHxYAAADCAQAABAAJAAUAAAAAAAAAoIGfAAAAenN0ZFVUBQABJX2TZWVudHJ5UEsBAhQDFAAACAAAgmAiWFFCKtYNAAAADQAAAAQACQAFAAAAAAAAAKCh4AAAAGxpbmtVVAUAASV9k2VlbnRyeVBLBQYAAAAABAAEAAsBAAAYAQAABwBhcmNoaXZl',
  'base64',
);

test('reads Node ZIP archives, including data descriptors, offsets, modes and timestamps', async () => {
  const padded = Buffer.concat([Buffer.alloc(5), fixture, Buffer.alloc(70_000)]);
  const view = new DataView(padded.buffer, padded.byteOffset + 5, fixture.length);
  const archive = new ZipBuffer(view);
  assert.equal(archive.comment, 'archive');
  assert.deepEqual([...archive.keys()], ['lib/日本語', 'report', 'zstd', 'link']);
  assert.deepEqual(
    [...ZipEntry.read(view)].map((e) => e.method),
    [8, 0, 93, 0],
  );
  assert.equal(archive.get('report').flags & 8, 8);
  assert.equal(archive.get('report').contentSync().toString(), 'onetwo');
  assert.equal(archive.get('link').isSymlink, true);
  assert.equal(archive.get('link').isFile, false);
  assert.equal(archive.get('link').contentSync().toString(), 'lib/日本語');
  for (const [name, entry] of archive) {
    assert.ok(entry instanceof zlib.ZipEntry);
    assert.equal(entry.mode, 0o640);
    assert.equal(entry.comment, 'entry');
    assert.deepEqual(entry.modified, modified);
    assert.deepEqual(entry.nameBuffer, Buffer.from(name));
    const content = await entry.content();
    const raw = entry.rawContentSync();
    assert.equal(entry.compressedSize, raw.length);
    assert.equal(entry.size, content.length);
    assert.equal(entry.crc32, native.crc32(content));
    assert.deepEqual(await collect(entry.contentIterator()), content);
    assert.deepEqual(await collect(entry.rawContentIterator()), raw);
    assert.deepEqual(await entry.rawContent(), raw);
    if (entry.compressed) {
      assert.deepEqual(content, payload);
      assert.deepEqual(
        entry.method === 8 ? native.inflateRawSync(raw) : native.zstdDecompressSync(raw),
        payload,
      );
    }
    const expected = Buffer.from(content);
    raw.fill(0);
    content.fill(0);
    assert.deepEqual(entry.contentSync(), expected);
  }
});

test('ZipBuffer edits use the last duplicate, preserve comments, and keep explicit entry order', async () => {
  const one = ZipEntry.createSync('one', Buffer.from('initial'));
  const dir = ZipEntry.createSync('lib/', new Uint8Array());
  const last = await ZipEntry.create('one', payload);
  const input = sync([one, dir, last], '備考');
  assert.equal([...ZipEntry.read(input)].length, 3);
  const archive = new ZipBuffer(input);
  assert.equal(archive.size, 2);
  assert.equal(archive.writable, true);
  assert.equal(archive.get('lib/').isDirectory, true);
  assert.equal(archive.get('lib/').mode, 0o755);
  assert.deepEqual(archive.get('one').contentSync(), payload);
  assert.equal(archive.delete('one'), true);
  assert.equal(archive.delete('one'), false);
  assert.throws(() => archive.get('one'), { code: 'ERR_ZIP_ENTRY_NOT_FOUND' });
  assert.equal(archive.addEntry(one), one);
  const bytes = Buffer.from('xxabcxx');
  const added = archive.addSync('new', new DataView(bytes.buffer, bytes.byteOffset + 2, 3), {
    method: 'store',
  });
  assert.equal(added.contentSync().toString(), 'abc');
  assert.equal(archive.get('new'), added);
  const link = ZipEntry.createSymlink('link', 'file');
  archive.addEntry(link);
  assert.equal(archive.get('link').mode, 0o777);
  const added2 = await archive.add('new', payload, { method: 'zstd', modified, comment: '🍵' });
  assert.equal(added2.method, 93);
  const names = [];
  archive.forEach(function (entry, name, owner) {
    assert.equal(this, archive);
    assert.equal(owner.get(name), entry);
    names.push(name);
  }, archive);
  assert.deepEqual(names, ['lib/', 'one', 'new', 'link']);
  assert.equal(new ZipBuffer(archive.toBufferSync()).comment, '備考');
  const copy = new ZipBuffer(await archive.toBuffer({ comment: 'edited' }));
  archive.clear();
  assert.equal(archive.size, 0);
  assert.deepEqual([...copy.keys()], names);
  assert.equal(copy.get('new').comment, '🍵');
  assert.equal(copy.comment, 'edited');
  assert.equal(new ZipBuffer(archive.toBufferSync('')).size, 0);
});

test('writes deflate, store and Zstandard as both streaming and buffered entries', async () => {
  for (const [method, id] of [
    ['store', 0],
    ['deflate', 8],
    ['zstd', 93],
  ]) {
    const data = Buffer.from('chunk🍵'.repeat(25_000));
    const buffered = await ZipEntry.create('data', data, { method, modified });
    let reads = 0;
    async function* chunks() {
      for (let i = 0; i < data.length; i += 32768) {
        reads++;
        yield data.subarray(i, i + 32768);
      }
    }
    const streaming = ZipEntry.createStream('chunks', chunks(), { method, modified });
    assert.equal(reads, 0);
    assert.throws(() => streaming.size, { code: 'ERR_INVALID_STATE' });
    assert.throws(() => streaming.contentSync(), { code: 'ERR_INVALID_STATE' });
    const stream = createZipArchive(
      (async function* () {
        yield buffered;
        yield streaming;
      })(),
      'streamed',
    );
    const output = await collect(stream);
    assert.equal(reads, Math.ceil(data.length / 32768));
    assert.equal(streaming.crc32, native.crc32(data));
    assert.equal(streaming.size, data.length);
    await assert.rejects(streaming.content(), { code: 'ERR_INVALID_STATE' });
    await assert.rejects(collect(createZipArchive([streaming])), { code: 'ERR_INVALID_STATE' });
    for (const Reader of new Set([ZipBuffer, native.ZipBuffer].filter(Boolean))) {
      const archive = new Reader(output);
      assert.equal(archive.comment, 'streamed');
      for (const entry of archive.values()) {
        assert.equal(entry.method, id);
        assert.deepEqual(entry.contentSync(), data);
        assert.deepEqual(await collect(entry.contentIterator()), data);
      }
      assert.deepEqual(new Reader(sync([buffered])).get('data').contentSync(), data);
    }
  }
});

test('a streaming entry has one owner, propagates failures and releases unused sources', async () => {
  const source = Readable.from([payload]);
  const entry = ZipEntry.createStream('owned', source);
  const iterator = entry[Symbol.asyncIterator]();
  await iterator.next();
  await assert.rejects(entry[Symbol.asyncIterator]().next(), { code: 'ERR_INVALID_STATE' });
  await iterator.return();
  assert.ok(source.destroyed);
  const second = Readable.from([payload]);
  const pending = ZipEntry.createStream('pending', second);
  assert.throws(() => sync([pending]), { code: 'ERR_INVALID_STATE' });
  assert.ok(second.destroyed);
  const third = Readable.from([payload]);
  async function* broken() {
    yield payload;
    throw new Error('read failed');
  }
  const stream = createZipArchive([
    ZipEntry.createStream('bad', broken()),
    ZipEntry.createStream('unused', third),
  ]);
  await assert.rejects(collect(stream), /read failed/);
  assert.ok(third.destroyed);
});

test(
  'destroying a ZIP interrupts a pending read and releases queued streams',
  { timeout: 5000 },
  async () => {
    for (const method of ['store', 'deflate']) {
      const started = Promise.withResolvers();
      const stalled = new Readable({
        read() {
          started.resolve();
        },
      });
      const queued = Readable.from([payload]);
      const output = createZipArchive(
        new Set([
          ZipEntry.createStream('first', stalled, { method }),
          ZipEntry.createStream('next', queued),
        ]),
      );
      const closed = once(output, 'close');
      output.resume();
      await started.promise;
      output.destroy();
      await closed;
      assert.ok(stalled.destroyed);
      assert.ok(queued.destroyed);
    }
    const unopened = Readable.from([payload]);
    const archive = createZipArchive([ZipEntry.createStream('unused', unopened)]);
    const closed = once(archive, 'close');
    archive.destroy();
    await closed;
    assert.ok(unopened.destroyed);
  },
);

test('embedded ZIPs, ZIP64 offsets and CP437 names', () => {
  const prefix = Buffer.from('preamble');
  const entries = [ZipEntry.createSync('x', payload)];
  for (const baseOffset of [0, prefix.length]) {
    const body = sync(entries, { baseOffset });
    const data = Buffer.concat([prefix, body]);
    assert.deepEqual(new ZipBuffer(data).get('x').contentSync(), payload);
    const offset = body.readUInt32LE(body.length - 6);
    assert.equal(data.readUInt32LE(offset + prefix.length - baseOffset), 0x02014b50);
  }
  const large = sync(entries, { baseOffset: 2 ** 32 });
  assert.equal(large.readUInt32LE(large.length - 98), 0x06064b50);
  assert.equal(large.readUInt32LE(large.length - 42), 0x07064b50);
  assert.equal(large.readUInt32LE(large.length - 6), 0xffffffff);
  const legacy = sync(entries);
  const central = legacy.readUInt32LE(legacy.length - 6);
  legacy.writeUInt16LE(0, 6);
  legacy.writeUInt16LE(0, central + 8);
  legacy[30] = legacy[central + 46] = 0x82;
  assert.deepEqual(new ZipBuffer(legacy).get('é').contentSync(), payload);
});

test('unflagged valid UTF-8 names and comments follow Node before CP437 fallback', () => {
  const input = sync([ZipEntry.createSync('Ç', payload, { comment: 'Ç' })], 'Ç');
  const directory = input.readUInt32LE(input.length - 8);
  input.writeUInt16LE(0, 6);
  input.writeUInt16LE(0, directory + 8);
  assert.deepEqual([...input.subarray(30, 32)], [0xc3, 0x87]);
  for (const Reader of new Set([ZipBuffer, native.ZipBuffer].filter(Boolean))) {
    const archive = new Reader(input);
    assert.equal(archive.comment, 'Ç');
    assert.equal(archive.get('Ç').comment, 'Ç');
    assert.deepEqual(archive.get('Ç').contentSync(), payload);
  }
});

test('a validated Info-ZIP Unicode Path survives editing while nameBuffer retains the original bytes', () => {
  function field(id, original, value) {
    const data = Buffer.from(value);
    const prefix = Buffer.alloc(9);
    prefix.writeUInt16LE(id);
    prefix.writeUInt16LE(data.length + 5, 2);
    prefix[4] = 1;
    prefix.writeUInt32LE(native.crc32(original), 5);
    return Buffer.concat([prefix, data]);
  }
  const label = field(0x7075, 'DATA', '資料');
  const note = field(0x6375, 'C', '備考');
  const extra = Buffer.concat([label, note]);
  const data = sync([ZipEntry.createSync('DATA', payload, { comment: 'C' })]);
  const central = data.readUInt32LE(data.length - 6);
  data.writeUInt16LE(0, 6);
  data.writeUInt16LE(0, central + 8);
  const length = data.readUInt16LE(central + 30);
  const position = central + 46 + 4 + length;
  data.writeUInt16LE(length + extra.length, central + 30);
  data.writeUInt32LE(data.readUInt32LE(data.length - 10) + extra.length, data.length - 10);
  const input = Buffer.concat([data.subarray(0, position), extra, data.subarray(position)]);
  const archive = new ZipBuffer(input);
  archive.addSync('other', payload);
  const output = archive.toBufferSync();
  assert.ok(output.includes(note));
  for (const Reader of new Set([ZipBuffer, native.ZipBuffer].filter(Boolean))) {
    for (const buffer of [input, output]) {
      const entry = new Reader(buffer).get('資料');
      assert.deepEqual(entry.nameBuffer, Buffer.from('DATA'));
      assert.equal(entry.comment, 'C');
      assert.deepEqual(entry.contentSync(), payload);
    }
  }
  input[position + 5] ^= 1;
  assert.deepEqual([...new ZipBuffer(input).keys()], ['DATA']);
});

test('DOS file attributes survive ZIP edits and compaction without introducing a Unix mode', async (t) => {
  const input = sync([
    ZipEntry.createSync('data', payload),
    ZipEntry.createSync('dir/', Buffer.alloc(0)),
  ]);
  const offset = (buf) => buf.readUInt32LE(buf.length - 6);
  const records = [
    [0, 0x21],
    [50, 0x10],
  ];
  for (const [relative, attributes] of records) {
    const pos = offset(input) + relative;
    assert.equal(input.readUInt32LE(pos), 0x02014b50);
    input.writeUInt16LE(20, pos + 4);
    input.writeUInt32LE(attributes, pos + 38);
  }
  function check(buf) {
    for (const [relative, attributes] of records) {
      const pos = offset(buf) + relative;
      assert.equal(buf.readUInt16LE(pos + 4), 20);
      assert.equal(buf.readUInt32LE(pos + 38), attributes);
    }
    assert.deepEqual(new ZipBuffer(buf).get('data').contentSync(), payload);
  }
  const memory = new ZipBuffer(input);
  assert.equal(memory.get('data').mode, 0);
  memory.addSync('new', payload);
  check(memory.toBufferSync());
  check(await memory.toBuffer());
  const dir = await mkdtemp(join(tmpdir(), 'phinbel-zip-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'dos.zip');
  await writeFile(path, input);
  const file = ZipFile.openSync(path, { writable: true });
  try {
    file.addSync('new', payload);
    check(await readFile(path));
    file.deleteSync('new');
    check(file.compactSync());
    check(await readFile(path));
  } finally {
    file.closeSync();
  }
});

test('checks sizes before allocation and CRC after decoding, with per-read and global ceilings', async () => {
  const tooLarge = { code: 'ERR_ZIP_ENTRY_TOO_LARGE' };
  const corrupt = { code: 'ERR_ZIP_ENTRY_CORRUPT' };
  const original = getMaxZipContentSize();
  assert.equal(original, 256 * 1024 * 1024);
  const entry = new ZipBuffer(fixture).get('lib/日本語');
  try {
    setMaxZipContentSize(0);
    assert.throws(() => entry.rawContentSync(), tooLarge);
    assert.throws(() => entry.contentSync(), tooLarge);
    await assert.rejects(entry.content(), tooLarge);
    assert.deepEqual(await entry.content({ maxSize: payload.length }), payload);
    assert.deepEqual(await collect(entry.contentIterator()), payload);
    await assert.rejects(collect(entry.contentIterator({ maxSize: 5 })), tooLarge);
    await assert.rejects(collect(entry.rawContentIterator({ maxSize: 1 })), tooLarge);
    assert.throws(() => setMaxZipContentSize(-1), { code: 'ERR_OUT_OF_RANGE' });
  } finally {
    setMaxZipContentSize(original);
  }
  const data = Buffer.from('1234');
  const stored = ZipEntry.createSync('one', data, { method: 'store' });
  data[0] = 65;
  assert.throws(() => stored.contentSync(), corrupt);
  assert.deepEqual(stored.contentSync({ verify: false }), data);
  await assert.rejects(collect(stored.contentIterator()), corrupt);
  const body = sync([ZipEntry.createSync('x', payload)]);
  const directory = body.readUInt32LE(body.length - 6);
  body.writeUInt32LE(10, 22);
  body.writeUInt32LE(10, directory + 24);
  const short = new ZipBuffer(body).get('x');
  assert.throws(() => short.contentSync({ verify: false }), corrupt);
  await assert.rejects(collect(short.contentIterator({ verify: false })), corrupt);
});

test('rejects malformed records, out-of-bounds lengths and unsupported multi-disk or encrypted data', () => {
  const invalid = { code: 'ERR_ZIP_INVALID_ARCHIVE' };
  const unsupported = { code: 'ERR_ZIP_UNSUPPORTED_FEATURE' };
  const badArgument = { code: 'ERR_INVALID_ARG_VALUE' };
  for (const body of [
    Buffer.alloc(0),
    fixture.subarray(0, fixture.length - 1),
    fixture.subarray(1),
  ])
    assert.throws(() => new ZipBuffer(body), invalid);
  const data = sync([ZipEntry.createSync('entry', payload)]);
  const directory = data.readUInt32LE(data.length - 6);
  for (const offset of [
    0,
    14,
    18,
    22,
    26,
    directory,
    directory + 16,
    directory + 28,
    directory + 42,
    data.length - 6,
  ]) {
    const bad = Buffer.from(data);
    bad[offset] ^= 0xff;
    assert.throws(() => new ZipBuffer(bad), invalid);
  }
  // A second complete footer inside the comment must not hide the real entries.
  const fakeFooter = 'PK\x05\x06' + '\0'.repeat(18);
  assert.throws(
    () => new ZipBuffer(sync([ZipEntry.createSync('real', payload)], fakeFooter)),
    invalid,
  );
  const trailer = Buffer.concat([data, Buffer.alloc(9)]);
  assert.deepEqual(new ZipBuffer(trailer).get('entry').contentSync(), payload);
  const multi = Buffer.from(data);
  multi[multi.length - 18] = 1;
  assert.throws(() => new ZipBuffer(multi), unsupported);
  const encrypted = Buffer.from(data);
  encrypted[6] |= 1;
  encrypted[directory + 8] |= 1;
  const entry = new ZipBuffer(encrypted).get('entry');
  assert.throws(() => entry.contentSync(), unsupported);
  assert.ok(entry.rawContentSync().length > 0);
  assert.throws(() => ZipEntry.createSync('x', payload, { method: 'bad' }), badArgument);
  assert.throws(() => ZipEntry.createSync('dir/', payload), badArgument);
  assert.throws(() => ZipEntry.createStream('dir/', []), badArgument);
  assert.throws(() => ZipEntry.createSync('', payload), badArgument);
  assert.throws(() => ZipEntry.createSync('x', 'text'), { code: 'ERR_INVALID_ARG_TYPE' });
  assert.throws(() => sync([], { baseOffset: -1 }), { code: 'ERR_OUT_OF_RANGE' });
  assert.throws(() => ZipEntry.createSync('あ'.repeat(22_000), payload), {
    code: 'ERR_ZIP_ENTRY_TOO_LARGE',
  });
  assert.throws(() => sync([], 'x'.repeat(65536)), { code: 'ERR_ZIP_ARCHIVE_TOO_LARGE' });
});

test('ZipFile queues edits, promotes streaming entries and compacts without mutating old members', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'phinbel-zip-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'entries.zip');
  await writeFile(path, fixture);
  const readOnly = ZipFile.openSync(path);
  assert.equal(readOnly.writable, false);
  assert.throws(() => readOnly.deleteSync('report'), { code: 'ERR_ZIP_NOT_WRITABLE' });
  readOnly.closeSync();
  const file = await ZipFile.open(path, { writable: true });
  const old = file.getSync('report');
  const stream = ZipEntry.createStream('stream', [payload, payload]);
  const first = file.addEntry(stream);
  const second = file.delete('link');
  const third = file.add('report', Buffer.from('replaced'));
  assert.throws(() => file.closeSync(), { code: 'ERR_INVALID_STATE' });
  assert.throws(() => file.getSync('report'), { code: 'ERR_INVALID_STATE' });
  assert.throws(() => file.addEntrySync(old), { code: 'ERR_INVALID_STATE' });
  assert.equal(await first, stream);
  assert.equal(await second, true);
  await third;
  assert.equal(file.deleteSync('link'), false);
  assert.deepEqual(stream.contentSync(), Buffer.concat([payload, payload]));
  assert.deepEqual(await collect(await file.stream('stream')), stream.contentSync());
  assert.equal(old.contentSync().toString(), 'onetwo');
  assert.equal((await file.get('report')).contentSync().toString(), 'replaced');
  assert.equal(file.addSync('dir/', Buffer.alloc(0)).isDirectory, true);
  assert.deepEqual(
    (await Array.fromAsync(file)).map((e) => e.name),
    [...file.keys()],
  );
  const compacted = file.compactSync();
  assert.equal(new ZipBuffer(compacted).comment, 'archive');
  assert.equal(new ZipBuffer(await collect(file.compact('small'))).comment, 'small');
  await file.close();
  const closed = { code: 'ERR_INVALID_STATE' };
  assert.throws(() => stream.contentSync(), closed);
  await assert.rejects(old.content(), closed);
  assert.throws(() => file.size, closed);
  assert.throws(() => file.has('stream'), closed);
  assert.throws(() => file.keys(), closed);
  await assert.rejects(file.get('stream'), closed);
  const saved = await readFile(path);
  assert.ok(compacted.length < saved.length);
  const reopened = new ZipBuffer(saved);
  assert.deepEqual([...reopened.keys()], ['lib/日本語', 'report', 'zstd', 'stream', 'dir/']);
  assert.deepEqual(reopened.get('stream').contentSync(), Buffer.concat([payload, payload]));
  const target = join(dir, 'target');
  const link = join(dir, 'link');
  await writeFile(target, payload);
  await symlink('target', link);
  const paths = new Map([
    [dir, 'root'],
    [target, 'root/target'],
    [link, 'root/link'],
  ]);
  const links = new ZipBuffer(await collect(zipFiles(paths, { followSymlinks: false })));
  assert.equal(links.get('root/').isDirectory, true);
  assert.equal(links.get('root/link').isSymlink, true);
  assert.equal(links.get('root/link').contentSync().toString(), 'target');
  const followed = new ZipBuffer(await collect(zipFiles(paths)));
  assert.deepEqual(followed.get('root/link').contentSync(), payload);
});

test('a Worker uses the host codecs and filesystem when available, with no native dependencies on plain Workers', async () => {
  for (const nodeCompat of [false, true]) {
    const result = await build({
      stdin: {
        resolveDir: process.cwd(),
        contents: `
          import zlib, { ZipEntry, ZipBuffer, ZipFile, createZipArchive, zipFiles } from 'node:zlib';
          import * as stream from 'node:stream/iter';
          const {gzipSync}=require('zlib');
          const {pullSync}=require('stream/iter');
          export default { async fetch(){
          const input=Uint8Array.from(atob('${fixture.toString('base64')}'),c=>c.charCodeAt(0));
          const codecs=await import('zlib/iter');
          const data=new ZipBuffer(input).get('lib/日本語').contentSync();
          const out=[];
          const host=globalThis.process?.getBuiltinModule?.('node:zlib');
          out.push(zlib.ZipEntry===ZipEntry,gzipSync===zlib.gzipSync,pullSync===stream.pullSync,
            host?['gzipSync','crc32','constants','Gzip','createZstdCompress'].every(k=>zlib[k]===host[k]):null);
          for(const format of ['Gzip','Deflate','Brotli','Zstd']){
            const encoded=pullSync(data,codecs['compress'+format+'Sync']());
            const res=stream.pull(encoded,codecs['decompress'+format]());
            const roundTrip=await stream.bytes(res);
            out.push(zlib.crc32(roundTrip)===zlib.crc32(data));
          }
          for (const method of ['store','deflate','zstd']) {
            const entry=ZipEntry.createStream('stream',[data,data],{method});
            const body=await stream.bytes(createZipArchive([entry],'roundtrip'));
            const zip=new ZipBuffer(body);
            out.push(zip.get('stream').method, (await stream.bytes(zip.get('stream').contentIterator())).length);
          }
          if(host) {
            const fs=process.getBuiltinModule('node:fs');
            fs.writeFileSync('/tmp/test.zip',input);
            const file=await ZipFile.open('/tmp/test.zip',{writable:true});
            await file.delete('link');
            const live=await file.addEntry(ZipEntry.createStream('new',[data]));
            out.push(live.contentSync().length, new ZipBuffer(await stream.bytes(file.compact())).size);
            await file.close();
            const outer=new ZipBuffer(await stream.bytes(zipFiles([['/tmp/test.zip','nested']])));
            out.push(new ZipBuffer(outer.get('nested').contentSync()).get('new').contentSync().length);
          } else {
            try{ZipFile.openSync('/tmp/test.zip')}catch(e){out.push(e.code)}
          }
          return Response.json(out);
        }}
      `,
      },
      platform: 'browser',
      format: 'esm',
      bundle: true,
      write: false,
      plugins: [phinbel.esbuild({ nodeCompat })],
    });
    const code = result.outputFiles[0].text;
    if (nodeCompat) {
      assert.match(code, /from ["']node:zlib/);
      assert.doesNotMatch(code, /brotli-lib|zstdify|pako|readable-stream|phinbel-buffer/);
    } else assert.doesNotMatch(code, /(?:from|import\()\s*["']node:|\beval\(|\bFunction\(/);
    assert.deepEqual(await request(code, nodeCompat ? config.compatibilityFlags : []), {
      status: 200,
      body: JSON.stringify([
        true,
        true,
        true,
        nodeCompat || null,
        true,
        true,
        true,
        true,
        0,
        900,
        8,
        900,
        93,
        900,
        ...(nodeCompat ? [450, 4, 450] : ['ERR_ZIP_UNSUPPORTED_FEATURE']),
      ]),
    });
  }
});

test('an existing native gzip import does not pull in portable codecs or archive implementations', async () => {
  const {
    outputFiles: [{ text }],
  } = await build({
    stdin: { contents: "export {gzipSync} from 'node:zlib'", resolveDir: process.cwd() },
    bundle: true,
    format: 'esm',
    platform: 'browser',
    write: false,
    plugins: [phinbel.esbuild({ nodeCompat: true })],
  });
  assert.match(text, /from ["']node:zlib/);
  assert.doesNotMatch(
    text,
    /ZipEntry|ZipBuffer|new-streams|crc-32|pako|zstdify|brotli-lib|readable-stream/,
  );
});

test('native ZIP and iterator modules link when the host exposes only a subset of codecs on default', async () => {
  const result = await build({
    stdin: {
      resolveDir: process.cwd(),
      contents: `
       import zlib, { ZipEntry, ZipBuffer, createZipArchiveSync, gzipSync } from './dist/adapters/zlib/native.js'
       import { compressGzipSync } from './dist/adapters/zlib/native-iter.js'
       import { bytesSync, pullSync } from './dist/adapters/zlib/native-streams.js'
       import { Buffer } from 'node:buffer'
       export default {
         fetch() {
           const entry=ZipEntry.createSync('data',Buffer.from('hello'.repeat(200)))
           const body=Buffer.concat([...createZipArchiveSync([entry])])
           const content=new ZipBuffer(body).get('data').contentSync()
           const encoded=bytesSync(pullSync(content,compressGzipSync()))
           return Response.json([gzipSync===zlib.gzipSync,zlib.gunzipSync(encoded).length,typeof zlib.zstdCompressSync])
         }
       }
    `,
    },
    write: false,
    format: 'esm',
    bundle: true,
    platform: 'browser',
    external: ['node:*'],
    plugins: [
      {
        name: 'reduced-host',
        setup(ctx) {
          ctx.onResolve({ filter: /^node:zlib$/ }, ({ namespace, path }) =>
            namespace === 'host' ? { path, external: true } : { path, namespace: 'host' },
          );
          ctx.onLoad({ filter: /.*/, namespace: 'host' }, () => ({
            contents: `
          import host from 'node:zlib'
          const {gzipSync,gunzipSync,deflateRawSync,inflateRawSync,crc32}=host
          export default {gzipSync,gunzipSync,deflateRawSync,inflateRawSync,crc32}
        `,
          }));
        },
      },
    ],
  });
  assert.deepEqual(await request(result.outputFiles[0].text), {
    status: 200,
    body: JSON.stringify([true, 1000, 'undefined']),
  });
});
