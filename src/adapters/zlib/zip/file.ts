import { Readable } from 'node:stream';

import { checked, createZipArchive, serializeArchive, serializeSync, ZipIndex } from './archive.js';
import { fromMember, header, location, promote, ZipEntry } from './entry.js';
import {
  type ArchiveOptions,
  Bytes,
  type EntryOptions,
  error,
  type Input,
  type ReadOptions,
  settings,
  type Source,
  text,
} from './shared.js';
import { directory } from './write.js';

// Never put a filesystem import in a plain Worker bundle. With nodejs_compat
// these are real file descriptors in the Worker's virtual filesystem.
function filesystem() {
  const fs = globalThis.process?.getBuiltinModule?.('node:fs');
  if (!fs?.openSync)
    throw error('ERR_ZIP_UNSUPPORTED_FEATURE', 'ZIP file access requires node:fs in nodejs_compat');
  return fs;
}

class OpenFile implements Source {
  readonly fs = filesystem();
  readonly fd: number;
  length = 0;
  closed = false;

  constructor(
    filename: string,
    readonly writable: boolean,
  ) {
    this.fd = this.fs.openSync(filename, writable ? 'r+' : 'r');
  }

  read(position: number, length: number) {
    if (this.closed) throw error('ERR_INVALID_STATE', 'Closed ZIP file');
    const data = Bytes.alloc(length);
    for (let offset = 0; offset < length;) {
      const n = this.fs.readSync(this.fd, data, offset, length - offset, position + offset);
      if (!n) throw error('ERR_ZIP_INVALID_ARCHIVE', 'Unexpected end of ZIP file');
      offset += n;
    }
    return data;
  }

  write(position: number, data: Buffer) {
    for (let offset = 0; offset < data.length;) {
      const n = this.fs.writeSync(this.fd, data, offset, data.length - offset, position + offset);
      if (!n) throw error('EIO', 'Unable to write ZIP file');
      offset += n;
    }
    return position + data.length;
  }

  close() {
    if (!this.closed) {
      this.fs.closeSync(this.fd);
      this.closed = true;
    }
  }
}

export class ZipFile extends ZipIndex {
  #file: OpenFile;
  #queue = Promise.resolve();
  #pending = 0;

  private constructor(file: OpenFile) {
    super(file);
    this.#file = file;
  }

  static openSync(filename: string, { writable = false } = {}) {
    const file = new OpenFile(filename, writable);
    try {
      file.length = file.fs.fstatSync(file.fd).size;
      return new ZipFile(file);
    } catch (cause) {
      file.close();
      throw cause;
    }
  }

  static async open(filename: string, options?: { writable?: boolean }) {
    return ZipFile.openSync(filename, options);
  }

  get size() {
    this.#ready(false);
    return super.size;
  }
  keys() {
    this.#ready(false);
    return super.keys();
  }
  has(name: string) {
    this.#ready(false);
    return super.has(name);
  }
  get writable() {
    return this.#file.writable;
  }
  get [Symbol.toStringTag]() {
    return 'ZipFile';
  }

  #ready(sync: boolean, write = false) {
    if (sync && this.#pending) throw error('ERR_INVALID_STATE', 'ZIP file operation in progress');
    if (this.#file.closed) throw error('ERR_INVALID_STATE', 'Closed ZIP file');
    if (write && !this.writable) throw error('ERR_ZIP_NOT_WRITABLE', 'Read-only ZIP file');
  }

  #enqueue<T>(task: () => Promise<T> | T) {
    this.#pending++;
    const result = this.#queue.then(task).finally(() => {
      this.#pending--;
    });
    this.#queue = result.then(
      () => {},
      () => {},
    );
    return result;
  }

  getSync(name: string) {
    this.#ready(true);
    return this.lookup(name);
  }
  async get(name: string) {
    this.#ready(false);
    return this.lookup(name);
  }
  async stream(name: string, options?: ReadOptions) {
    const entry = await this.get(name);
    return Readable.from(entry.contentIterator(options), { objectMode: false });
  }
  *entries() {
    for (const name of this.keys()) yield [name, this.get(name)] as const;
  }
  *values() {
    for (const name of this.keys()) yield this.get(name);
  }
  entriesSync() {
    this.#ready(true);
    return this.entriesByName.entries();
  }
  valuesSync() {
    this.#ready(true);
    return this.entriesByName.values();
  }
  [Symbol.iterator]() {
    return this.entries();
  }
  async *[Symbol.asyncIterator]() {
    yield* this.values();
  }

  forEach(
    callback: (entry: Promise<ZipEntry>, name: string, archive: ZipFile) => void,
    thisArg?: unknown,
  ) {
    for (const [name, entry] of this.entries()) callback.call(thisArg, entry, name, this);
  }

  forEachSync(
    callback: (entry: ZipEntry, name: string, archive: ZipFile) => void,
    thisArg?: unknown,
  ) {
    for (const [name, entry] of this.entriesSync()) callback.call(thisArg, entry, name, this);
  }

  // Overwrite only the central directory. Previous local headers and member
  // bytes stay in place, so already returned entries keep working after edits.
  #commit(name: string, end: number, entry?: ZipEntry, start = 0) {
    const offset = this.directoryStart;
    const records = [];
    for (const [key, existing] of this.entriesByName) {
      if (key !== name) records.push({ header: existing[header], offset: existing[location]! });
      else if (entry) records.push({ header: entry[header], offset });
    }
    if (entry && !this.has(name)) records.push({ header: entry[header], offset });
    let position = end;
    for (const chunk of directory(records, end, this.originalComment)) {
      position = this.#file.write(position, chunk);
    }
    this.#file.fs.ftruncateSync(this.#file.fd, position);
    this.#file.length = position;
    this.directoryStart = end;
    if (entry) {
      entry[promote](this.#file, start);
      const member = { header: entry[header], offset, start, source: this.#file };
      this.entriesByName.set(name, ZipEntry[fromMember](member));
    } else {
      this.entriesByName.delete(name);
    }
  }

  addEntrySync(entry: ZipEntry) {
    this.#ready(true, true);
    let position = this.directoryStart;
    let start = 0;
    for (const chunk of checked(entry)) {
      position = this.#file.write(position, chunk);
      if (!start) start = position;
    }
    this.#commit(entry.name, position, entry, start);
    return entry;
  }

  #add(make: () => ZipEntry | Promise<ZipEntry>) {
    return this.#enqueue(async () => {
      this.#ready(false, true);
      const entry = await make();
      let position = this.directoryStart;
      let start = 0;
      for await (const chunk of checked(entry)) {
        position = this.#file.write(position, chunk);
        if (!start) start = position;
      }
      this.#commit(entry.name, position, entry, start);
      return entry;
    });
  }

  addEntry(entry: ZipEntry) {
    return this.#add(() => entry);
  }

  addSync(name: string, data: Input, options?: EntryOptions) {
    this.#ready(true, true);
    return this.addEntrySync(ZipEntry.createSync(name, data, options));
  }

  add(name: string, data: Input, options?: EntryOptions) {
    return this.#add(() => ZipEntry.create(name, data, options));
  }

  #remove(name: string) {
    if (!this.has(name)) return false;
    this.#commit(name, this.directoryStart);
    return true;
  }
  deleteSync(name: string) {
    this.#ready(true, true);
    return this.#remove(name);
  }
  delete(name: string) {
    return this.#enqueue(() => {
      this.#ready(false, true);
      return this.#remove(name);
    });
  }

  compactSync(comment?: string) {
    return Bytes.concat([
      ...serializeSync(this.valuesSync(), settings(comment, this.originalComment)),
    ]);
  }

  compact(comment?: string) {
    this.#ready(false);
    return serializeArchive(
      [...this.entriesByName.values()],
      settings(comment, this.originalComment),
    );
  }

  closeSync() {
    if (this.#pending) throw error('ERR_INVALID_STATE', 'ZIP file operation in progress');
    this.#file.close();
  }
  close() {
    return this.#enqueue(() => this.#file.close());
  }
  [Symbol.dispose]() {
    this.closeSync();
  }
  [Symbol.asyncDispose]() {
    return this.close();
  }
}

export function zipFiles(
  files: Iterable<readonly [string, string]>,
  options: string | (ArchiveOptions & { followSymlinks?: boolean }) = {},
) {
  const follow = typeof options === 'string' || options.followSymlinks !== false;
  function* entries() {
    const fs = filesystem();
    for (const [path, name] of files) {
      text(path, 'sourcePath');
      text(name, 'entryName');
      const stat = follow ? fs.statSync(path) : fs.lstatSync(path);
      const info = { mode: stat.mode, modified: stat.mtime };
      if (stat.isDirectory()) {
        yield ZipEntry.createSync(name.endsWith('/') ? name : name + '/', Bytes.alloc(0), info);
      } else if (stat.isSymbolicLink()) {
        yield ZipEntry.createSymlink(name, fs.readlinkSync(path), info);
      } else {
        yield ZipEntry.createStream(name, fs.createReadStream(path), info);
      }
    }
  }
  return createZipArchive(entries(), options);
}
