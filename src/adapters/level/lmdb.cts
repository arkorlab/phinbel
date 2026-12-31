import hooks = require('node:async_hooks');
import Tables = require('./tables.cjs');

interface KeyCodec {
  toBufferKey(value: unknown): Uint8Array;
  fromBufferKey(value: Uint8Array): unknown;
  compareKeys(a: unknown, b: unknown): number;
}
interface Messages {
  pack(value: unknown): Uint8Array;
  unpack(bytes: Uint8Array): unknown;
}
interface Options {
  path?: string;
  name?: string;
  encoding?: 'json' | 'string' | 'binary' | 'msgpack' | 'ordered-binary';
  keyEncoding?: 'uint32' | 'binary' | 'ordered-binary';
  readOnly?: boolean;
  dupSort?: boolean;
  encryptionKey?: unknown;
  compression?: unknown;
  noSubdir?: boolean;
  useVersions?: boolean;
  encoder?: unknown;
  decoder?: unknown;
  keyEncoder?: unknown;
}
interface Put {
  version?: number;
  noOverwrite?: boolean;
  append?: boolean;
  appendDup?: boolean;
  noDupData?: boolean;
}
interface Range {
  reverse?: boolean;
  limit?: number;
  offset?: number;
  start?: unknown;
  end?: unknown;
  inclusiveEnd?: boolean;
  exclusiveStart?: boolean;
  versions?: boolean;
}
type Rows = Map<string, Buffer>;

const ABORT = 4.452694326329068e-106;
const IF_EXISTS = 3.542694326329068e-103;

function validate(options: Options) {
  if (
    options.encryptionKey != null ||
    options.dupSort ||
    options.compression ||
    options.noSubdir ||
    options.encoder ||
    options.decoder ||
    options.keyEncoder
  )
    throw new Error('Unsupported LMDB storage options in a Worker');
}
function binary(value: unknown) {
  if (!(value instanceof Uint8Array)) throw new TypeError('Expected binary data');
  return Buffer.from(value);
}

function create(codec: KeyCodec, messages: Messages): object {
  class Database {
    readonly prefix: string;
    closed = false;
    constructor(
      readonly data: Tables,
      readonly path: string,
      readonly options: Options,
      readonly root = true,
      readonly context = new hooks.AsyncLocalStorage<Rows>(),
    ) {
      validate(options);
      this.prefix = Tables.prefix(options.name);
    }
    openDB(name: string | Options, options?: Options) {
      return new Database(
        this.data,
        this.path,
        { ...this.options, ...(typeof name === 'string' ? { ...options, name } : name) },
        false,
        this.context,
      );
    }
    private key(value: unknown) {
      const encoding = this.options.keyEncoding;
      const bytes =
        encoding === 'uint32'
          ? Tables.uint32(value)
          : encoding === 'binary'
            ? binary(value)
            : Buffer.from(codec.toBufferKey(value));
      if (!bytes.length) throw new Error('Empty key');
      return this.prefix + bytes.toString('hex');
    }
    private decodeKey(id: string) {
      const value = Buffer.from(id.slice(this.prefix.length), 'hex');
      switch (this.options.keyEncoding) {
        case 'uint32':
          return value.readUInt32BE();
        case 'binary':
          return value;
        default:
          return codec.fromBufferKey(value);
      }
    }
    private encode(value: unknown) {
      switch (this.options.encoding) {
        case 'json':
          return Buffer.from(JSON.stringify(value));
        case 'binary':
          return binary(value);
        case 'string':
          return Buffer.from(String(value));
        case 'ordered-binary':
          return Buffer.from(codec.toBufferKey(value));
        default:
          return Buffer.from(messages.pack(value));
      }
    }
    private decode(bytes: Buffer) {
      switch (this.options.encoding) {
        case 'json':
          return JSON.parse(bytes.toString());
        case 'binary':
          return bytes;
        case 'string':
          return bytes.toString();
        case 'ordered-binary':
          return codec.fromBufferKey(bytes);
        default:
          return messages.unpack(bytes);
      }
    }
    private get rows() {
      if (this.closed) throw new Error('Database is closed');
      const tx = this.context.getStore();
      return tx ? this.data.active(tx) : this.data.entries;
    }
    private write<T>(action: (rows: Rows) => T): T {
      if (this.options.readOnly || this.closed) throw new Error('Database is read-only or closed');
      const current = this.context.getStore();
      if (current) return action(this.data.active(current));
      const next = this.data.begin();
      try {
        const result = action(next);
        this.data.finish(next, result !== ABORT);
        return result;
      } catch (error) {
        this.data.finish(next, false);
        throw error;
      }
    }
    transactionSync<T>(action: () => T): T {
      if (this.context.getStore()) throw new Error('Nested transactions are unavailable');
      return this.write((rows) => {
        const result = this.context.run(rows, action);
        if (result instanceof Promise)
          throw new TypeError('Use transaction() with async callbacks');
        return result;
      });
    }
    async transaction<T>(action: () => Promise<T> | T) {
      if (this.context.getStore()) throw new Error('Nested transactions are unavailable');
      if (this.options.readOnly || this.closed) throw new Error('Database is read-only or closed');
      const next = this.data.begin();
      try {
        const result = await this.context.run(next, action);
        this.data.finish(next, result !== ABORT);
        return result;
      } catch (error) {
        this.data.finish(next, false);
        throw error;
      }
    }
    private entry(bytes: Buffer) {
      const versioned = this.options.useVersions;
      const value = this.decode(Buffer.from(versioned ? bytes.subarray(8) : bytes));
      return versioned ? { value, version: bytes.readDoubleLE() } : { value };
    }
    getEntry(key: unknown) {
      const bytes = this.rows.get(this.key(key));
      if (bytes) return this.entry(bytes);
    }
    get(key: unknown) {
      return this.getEntry(key)?.value;
    }
    getBinary(key: unknown) {
      const bytes = this.rows.get(this.key(key));
      if (bytes) return Buffer.from(this.options.useVersions ? bytes.subarray(8) : bytes);
    }
    async getMany(keys: unknown[]) {
      return keys.map((key) => this.get(key));
    }
    private matches(row: Buffer | undefined, expected?: number | null) {
      if (expected === undefined) return true;
      if (expected === null) return !row;
      if (expected === IF_EXISTS) return !!row;
      if (!this.options.useVersions) throw new Error('Version conditions require useVersions');
      return row?.readDoubleLE() === expected;
    }
    doesExist(key: unknown, expected?: number) {
      const row = this.rows.get(this.key(key));
      return !!row && this.matches(row, expected);
    }
    private putValue(
      key: unknown,
      value: unknown,
      version: number | Put = {},
      expected?: number | null,
    ) {
      const options = typeof version === 'number' ? { version } : version;
      if (options.append || options.appendDup || options.noDupData)
        throw new Error('Append and duplicate options are unavailable in Workers');
      const id = this.key(key);
      const bytes = this.encode(value);
      return this.write((rows) => {
        if ((options.noOverwrite && rows.has(id)) || !this.matches(rows.get(id), expected))
          return false;
        if (this.options.useVersions) {
          const header = Buffer.alloc(8);
          header.writeDoubleLE(options.version ?? 0);
          rows.set(id, Buffer.concat([header, bytes]));
        } else rows.set(id, bytes);
        return true;
      });
    }
    putSync(key: unknown, value: unknown, version?: number | Put) {
      return this.putValue(key, value, version);
    }
    async put(key: unknown, value: unknown, version?: number | Put, expected?: number | null) {
      return this.putValue(key, value, version, expected);
    }
    removeSync(key: unknown, expected?: number) {
      const id = this.key(key);
      return this.write((rows) => this.matches(rows.get(id), expected) && rows.delete(id));
    }
    async remove(key: unknown, expected?: number) {
      return this.removeSync(key, expected);
    }
    getRange(opts: Range = {}) {
      const start = opts.start === undefined ? undefined : this.key(opts.start);
      const end = opts.end === undefined ? undefined : this.key(opts.end);
      const rows = this.rows;
      const ids = [...rows.keys()]
        .filter((id) => {
          if (!id.startsWith(this.prefix)) return false;
          if (start && (opts.reverse ? id > start : id < start)) return false;
          if (start === id && opts.exclusiveStart) return false;
          if (end && (opts.reverse ? id < end : id > end)) return false;
          return end !== id || opts.inclusiveEnd;
        })
        .sort();
      if (opts.reverse) ids.reverse();
      const offset = opts.offset ?? 0;
      return ids.slice(offset, opts.limit == null ? undefined : offset + opts.limit).map((id) => {
        const entry = this.entry(rows.get(id)!);
        return { key: this.decodeKey(id), ...(opts.versions ? entry : { value: entry.value }) };
      });
    }
    getKeys(opts?: Range) {
      return this.getRange(opts).map((entry) => entry.key);
    }
    getCount(opts?: Range) {
      return this.getRange(opts).length;
    }
    clearSync() {
      this.write((rows) => Tables.drop(rows, this.prefix));
    }
    async clearAsync() {
      this.clearSync();
    }
    async clear() {
      this.clearSync();
    }
    async close() {
      if (this.closed) return;
      if (this.root) this.data.close();
      this.closed = true;
    }
  }

  function open(path: string | Options = {}, options: Options = {}) {
    const opts = typeof path === 'string' ? { ...options, path } : path;
    validate(opts);
    const dir = opts.path ?? '/tmp/' + crypto.randomUUID();
    return new Database(new Tables(dir, 'lmdb', opts.readOnly), dir, opts);
  }
  return {
    open,
    ABORT,
    IF_EXISTS,
    compareKeys: codec.compareKeys,
    compareKey: codec.compareKeys,
    keyValueToBuffer: codec.toBufferKey,
    bufferToKeyValue: codec.fromBufferKey,
  };
}
export = create;
