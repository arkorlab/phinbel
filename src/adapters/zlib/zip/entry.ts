import {
  crc32,
  createDeflateRaw,
  createInflateRaw,
  createZstdCompress,
  createZstdDecompress,
  deflateRaw,
  deflateRawSync,
  inflateRawSync,
  zstdCompress,
  zstdCompressSync,
  zstdDecompressSync,
} from 'node:zlib';

import { directoryOf, type Member } from './read.js';
import {
  badArgument,
  Bytes,
  encoded,
  type EntryOptions,
  error,
  type Header,
  type Input,
  integer,
  limitError,
  memory,
  type ReadOptions,
  type Source,
  text,
  unsupported,
  view,
} from './shared.js';
import { type Chunks, transform } from './stream.js';
import { descriptor, localHeader } from './write.js';

let ceiling = 256 * 1024 * 1024;

export function getMaxZipContentSize() {
  return ceiling;
}

export function setMaxZipContentSize(size: number) {
  ceiling = integer(size, 'size');
}

function metadata(name: string, options: EntryOptions, symlink = false): Header {
  if (!text(name, 'filename')) badArgument('filename', true);
  const dir = name.endsWith('/');
  const {
    method = 'deflate',
    mode = symlink ? 0o777 : dir ? 0o755 : 0o644,
    modified = new Date(Math.floor(Date.now() / 2000) * 2000),
    comment = '',
  } = options;
  if (!(modified instanceof Date) || Number.isNaN(modified.getTime())) badArgument('modified');
  if (method !== 'deflate' && method !== 'store' && method !== 'zstd') badArgument('method', true);
  return {
    name,
    nameBuffer: encoded(name, 'filename'),
    comment,
    commentBuffer: encoded(comment, 'comment'),
    modified: new Date(modified),
    symlink,
    mode: integer(mode, 'mode', 0xffffffff) & 0o7777,
    flags: 0x800,
    method: method === 'store' ? 0 : method === 'deflate' ? 8 : 93,
    size: 0,
    compressedSize: 0,
    crc32: 0,
  };
}

function corrupt(name: string) {
  return error('ERR_ZIP_ENTRY_CORRUPT', 'Invalid ZIP data, length or CRC for ' + name);
}

function state(message: string) {
  return error('ERR_INVALID_STATE', message);
}

export const header = Symbol('header');
export const promote = Symbol('promote');
export const serializeEntry = Symbol('serializeEntry');
export const fromMember = Symbol('fromMember');
export const location = Symbol('location');

function release(source?: Chunks) {
  if (source && 'destroy' in source && typeof source.destroy === 'function') source.destroy();
}

export class ZipEntry {
  readonly [header]: Header;
  readonly [location]?: number;
  #source?: Source;
  #start = 0;
  #stream?: Chunks;
  #pending = false;

  private constructor(info: Header, source?: Source, start = 0, offset?: number) {
    this[location] = offset;
    this[header] = info;
    this.#source = source;
    this.#start = start;
  }

  static [fromMember](member: Member) {
    return new ZipEntry(member.header, member.source, member.start, member.offset);
  }

  static *read(buffer: Input) {
    for (const member of directoryOf(memory(buffer)).members) yield ZipEntry[fromMember](member);
  }

  static #prepare(filename: string, data: Input, options: EntryOptions) {
    const h = metadata(filename, options);
    const input = view(data);
    if (filename.endsWith('/') && input.length) badArgument('directory content', true);
    h.crc32 = crc32(input);
    h.size = input.length;
    if (!input.length) h.method = 0;
    const finish = (compressed: Buffer) => {
      if (compressed.length >= input.length) h.method = 0;
      const raw = h.method ? compressed : input;
      h.compressedSize = raw.length;
      return new ZipEntry(h, memory(raw));
    };
    return { input, method: h.method, finish };
  }

  static createSync(filename: string, data: Input, options: EntryOptions = {}) {
    const { input, method, finish } = ZipEntry.#prepare(filename, data, options);
    if (!method) return finish(input);
    return finish(method === 8 ? deflateRawSync(input) : zstdCompressSync(input));
  }

  static async create(filename: string, data: Input, options: EntryOptions = {}) {
    const { input, method, finish } = ZipEntry.#prepare(filename, data, options);
    if (!method) return finish(input);
    const compress = method === 8 ? deflateRaw : zstdCompress;
    const compressed = await new Promise<Buffer>((resolve, reject) => {
      compress(input, (err, result) => (err ? reject(err) : resolve(result)));
    });
    return finish(compressed);
  }

  static createSymlink(filename: string, target: string, options?: Omit<EntryOptions, 'method'>) {
    const h = metadata(filename, { ...options, method: 'store' }, true);
    const input = Bytes.from(text(target, 'target'));
    h.crc32 = crc32(input);
    h.size = h.compressedSize = input.length;
    return new ZipEntry(h, memory(input));
  }

  static createStream(filename: string, source: Chunks, options: EntryOptions = {}) {
    const h = metadata(filename, options);
    if (filename.endsWith('/')) badArgument('filename', true);
    h.flags |= 8;
    const entry = new ZipEntry(h);
    entry.#stream = source;
    entry.#pending = true;
    return entry;
  }

  #finalized() {
    if (this.#pending) throw state('The streaming entry has not finished serializing');
    return this[header];
  }

  get size() {
    return this.#finalized().size;
  }
  get compressedSize() {
    return this.#finalized().compressedSize;
  }
  get crc32() {
    return this.#finalized().crc32;
  }
  get compressed() {
    return this.method !== 0;
  }
  get method() {
    return this[header].method;
  }
  get flags() {
    return this[header].flags;
  }
  get name() {
    return this[header].name;
  }
  get nameBuffer() {
    return this[header].nameBuffer;
  }
  get comment() {
    return this[header].comment;
  }
  get modified() {
    return new Date(this[header].modified);
  }
  get mode() {
    return this[header].mode;
  }
  get isSymlink() {
    return this[header].symlink;
  }
  get isDirectory() {
    return this.name.endsWith('/');
  }
  get isFile() {
    return !this.isDirectory && !this.isSymlink;
  }

  #check(raw: boolean, limit?: number) {
    if (!this.#source) throw state('No readable data for streaming ZIP entry ' + this.name);
    if (this.#source.closed) throw state('The backing ZIP file is closed');
    if (limit !== undefined && (raw ? this.compressedSize : this.size) > limit)
      limitError('ZIP entry ' + this.name + ' exceeds ' + limit + ' bytes');
    if (!raw) {
      if (this.flags & 1) unsupported('Encrypted ZIP entry');
      if (this.method !== 0 && this.method !== 8 && this.method !== 93)
        unsupported('Compression method ' + this.method);
    }
    return this.#source;
  }

  #verify(size: number, checksum: number, verify: boolean) {
    if (size !== this.size || (verify && checksum !== this.crc32)) throw corrupt(this.name);
  }

  rawContentSync({ maxSize = ceiling }: ReadOptions = {}) {
    return Bytes.from(this.#check(true, maxSize).read(this.#start, this.compressedSize));
  }

  async rawContent(options?: ReadOptions) {
    return this.rawContentSync(options);
  }

  contentSync({ verify = true, maxSize = ceiling }: ReadOptions = {}) {
    const source = this.#check(false, maxSize);
    if (!this.compressed && this.compressedSize !== this.size) throw corrupt(this.name);
    const raw = source.read(this.#start, this.compressedSize);
    const options = { maxOutputLength: Math.max(1, this.size) };
    let result: Buffer;
    try {
      result =
        this.method === 8
          ? inflateRawSync(raw, options)
          : this.method === 93
            ? zstdDecompressSync(raw, options)
            : Bytes.from(raw);
    } catch {
      throw corrupt(this.name);
    }
    this.#verify(result.length, verify ? crc32(result) : 0, verify);
    return result;
  }

  async content({ verify, maxSize = ceiling }: ReadOptions = {}) {
    const chunks: Buffer[] = [];
    for await (const chunk of this.contentIterator({ verify, maxSize })) chunks.push(chunk);
    return Bytes.concat(chunks);
  }

  *#raw(maxSize?: number) {
    const source = this.#check(true, maxSize);
    for (let at = 0; at < this.compressedSize; at += 65536) {
      const length = Math.min(65536, this.compressedSize - at);
      yield source.read(this.#start + at, length);
    }
  }

  async *rawContentIterator({ maxSize }: ReadOptions = {}) {
    yield* this.#raw(maxSize);
  }

  async *contentIterator({ verify = true, maxSize }: ReadOptions = {}) {
    this.#check(false, maxSize);
    const input = this.#raw();
    const options = { maxOutputLength: Math.max(1, this.size) };
    const stream =
      this.method === 8
        ? transform(input, createInflateRaw(options))
        : this.method === 93
          ? transform(input, createZstdDecompress(options))
          : input;
    let size = 0;
    let checksum = 0;
    try {
      for await (const chunk of stream) {
        size += chunk.length;
        if (size > this.size) throw corrupt(this.name);
        if (verify) checksum = crc32(chunk, checksum);
        yield chunk;
      }
    } catch (cause) {
      if ((cause as NodeJS.ErrnoException)?.code === 'ERR_INVALID_STATE') throw cause;
      throw corrupt(this.name);
    }
    this.#verify(size, checksum, verify);
  }

  *[Symbol.iterator]() {
    if (!this.#source) throw state('A streaming entry cannot be serialized synchronously');
    yield localHeader(this[header]);
    yield* this.#raw();
    if (this.flags & 8) yield descriptor(this[header]);
  }

  async *#consume(source: Chunks) {
    const h = this[header];
    for await (const chunk of source) {
      if (!(chunk instanceof Uint8Array)) badArgument('stream chunk');
      h.size += chunk.length;
      h.crc32 = crc32(chunk, h.crc32);
      if (chunk.length) yield chunk;
    }
  }

  [Symbol.asyncIterator]() {
    return this[serializeEntry]();
  }

  async *[serializeEntry](signal?: AbortSignal): AsyncGenerator<Buffer> {
    if (this.#source) {
      yield* this[Symbol.iterator]();
      return;
    }
    if (!this.#stream) throw state('ZIP stream has already been consumed');
    // Claim the source before yielding the header. Even cancellation at
    // that first yield must close a supplied file stream.
    const source = this.#stream;
    this.#stream = undefined;
    const h = this[header];
    const abort = () => release(source);
    signal?.addEventListener('abort', abort, { once: true });
    try {
      yield localHeader(h);
      const input = this.#consume(source);
      const output =
        h.method === 8
          ? transform(input, createDeflateRaw())
          : h.method === 93
            ? transform(input, createZstdCompress())
            : input;
      for await (const chunk of output) {
        h.compressedSize += chunk.length;
        yield view(chunk);
      }
      this.#pending = false;
      yield descriptor(h);
    } finally {
      signal?.removeEventListener('abort', abort);
      if (this.#pending && !signal?.aborted) release(source);
    }
  }

  // Only ZipFile can make a spent streaming entry readable.
  [promote](source: Source, start: number) {
    if (!this.#source) {
      this.#source = source;
      this.#start = start;
    }
  }

  [Symbol.dispose]() {
    const source = this.#stream;
    this.#stream = undefined;
    release(source);
  }

  async [Symbol.asyncDispose]() {
    this[Symbol.dispose]();
  }
}
