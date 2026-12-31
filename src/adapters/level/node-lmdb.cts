import Tables = require('./tables.cjs');

type Key = string | number | Buffer;
interface KeyOptions {
  keyIsUint32?: boolean;
  keyIsBuffer?: boolean;
  keyIsString?: boolean;
}
interface PutOptions extends KeyOptions {
  noOverwrite?: boolean;
  append?: boolean;
  appendDup?: boolean;
  noDupData?: boolean;
}
interface DbOptions extends KeyOptions {
  name?: string | null;
  create?: boolean;
  dupSort?: boolean;
  reverseKey?: boolean;
  txn?: Txn;
}
interface Options {
  path: string;
  maxDbs?: number;
  readOnly?: boolean;
  noSubdir?: boolean;
}
function kind(options: KeyOptions) {
  if (options.keyIsUint32) return 'uint32';
  if (options.keyIsBuffer) return 'buffer';
  if (options.keyIsString) return 'string';
}
function utf16(input: string) {
  if (typeof input !== 'string') throw new TypeError('Expected a string');
  return Buffer.from(input + '\0', 'utf16le');
}
function bytes(input: Buffer) {
  if (!(input instanceof Uint8Array)) throw new TypeError('Expected a binary value');
  return Buffer.from(input);
}

class Dbi {
  closed = false;
  constructor(
    readonly data: Tables,
    readonly prefix: string,
    readonly encoding: string,
  ) {}
  key(key: Key, opts: KeyOptions = {}) {
    const type = kind(opts) ?? this.encoding;
    if ((type === 'uint32') !== (this.encoding === 'uint32'))
      throw new TypeError('Wrong integer key type');
    const encoded =
      type === 'uint32'
        ? Tables.uint32(key)
        : type === 'buffer'
          ? bytes(key as Buffer)
          : utf16(key as string);
    if (!encoded.length) throw new RangeError('Empty binary key');
    return this.prefix + encoded.toString('hex');
  }
  close() {
    this.closed = true;
  }
  drop(opts: { justFreePages?: boolean; txn?: Txn } = {}) {
    const tx = opts.txn ?? new Txn(this.data, false);
    try {
      const entries = tx.view(this, true);
      Tables.drop(entries, this.prefix);
      if (opts.justFreePages) entries.set(this.prefix, Buffer.from(this.encoding));
      if (!opts.txn) tx.commit();
      if (!opts.justFreePages) this.close();
    } catch (error) {
      if (!opts.txn) tx.abort();
      throw error;
    }
  }
}

class Txn {
  #rows?: Map<string, Buffer>;
  constructor(
    readonly data: Tables,
    readonly readOnly: boolean,
  ) {
    this.#rows = readOnly ? data.entries : data.begin();
  }
  view(db?: Dbi, write = false) {
    if (!this.#rows) throw new Error('Transaction is inactive');
    if (write && this.readOnly) throw new Error('Read-only transaction');
    if (db && (db.data !== this.data || db.closed || !this.#rows.has(db.prefix)))
      throw new Error('Invalid database handle');
    // The environment may have been closed since a reader took its snapshot.
    void this.data.entries;
    return this.#rows;
  }
  private put(db: Dbi, key: Key, value: Buffer, opts: PutOptions = {}) {
    if (opts.append || opts.appendDup || opts.noDupData)
      throw new Error('Append and duplicate options are unavailable in Workers');
    const entries = this.view(db, true);
    const id = db.key(key, opts);
    if (opts.noOverwrite && entries.has(id)) throw new Error('MDB_KEYEXIST');
    entries.set(id, value);
  }
  putBinary(db: Dbi, key: Key, value: Buffer, opts?: PutOptions) {
    this.put(db, key, bytes(value), opts);
  }
  putString(db: Dbi, key: Key, value: string, opts?: PutOptions) {
    this.put(db, key, utf16(value), opts);
  }
  putNumber(db: Dbi, key: Key, value: number, opts?: PutOptions) {
    const data = Buffer.alloc(8);
    data.writeDoubleLE(value);
    this.put(db, key, data, opts);
  }
  putBoolean(db: Dbi, key: Key, value: boolean, opts?: PutOptions) {
    this.put(db, key, Buffer.from([value ? 1 : 0]), opts);
  }
  getBinary(db: Dbi, key: Key, opts?: KeyOptions) {
    const value = this.view(db).get(db.key(key, opts));
    return value ? Buffer.from(value) : null;
  }
  getString(db: Dbi, key: Key, opts?: KeyOptions) {
    const data = this.getBinary(db, key, opts);
    return data ? data.toString('utf16le', 0, data.length - 2) : null;
  }
  getNumber(db: Dbi, key: Key, opts?: KeyOptions) {
    return this.getBinary(db, key, opts)?.readDoubleLE() ?? null;
  }
  getBoolean(db: Dbi, key: Key, opts?: KeyOptions) {
    const data = this.getBinary(db, key, opts);
    return data ? !!data[0] : null;
  }
  del(db: Dbi, key: Key, opts?: KeyOptions) {
    if (!this.view(db, true).delete(db.key(key, opts))) throw new Error('MDB_NOTFOUND');
  }
  private finish(commit: boolean) {
    const entries = this.view();
    if (!this.readOnly) this.data.finish(entries, commit);
    this.#rows = undefined;
  }
  commit() {
    this.finish(true);
  }
  abort() {
    this.finish(false);
  }
}

class Env {
  #data?: Tables;
  #limit = 0;
  open(opts: Options) {
    if (this.#data) throw new Error('Environment already open');
    if (opts.noSubdir) throw new Error('Workers require a named directory for the environment');
    this.#limit = opts.maxDbs ?? 0;
    this.#data = new Tables(opts.path, 'node-lmdb', opts.readOnly);
  }
  private get data() {
    if (!this.#data) throw new Error('Environment is closed');
    return this.#data;
  }
  openDbi(opts: DbOptions) {
    if (opts.dupSort || opts.reverseKey)
      throw new Error('Duplicate and reverse keys are unavailable in Workers');
    const prefix = Tables.prefix(opts.name);
    const entries = opts.txn ? opts.txn.view() : this.data.entries;
    if (opts.txn && opts.txn.data !== this.data) throw new Error('Invalid transaction');
    const encoding = kind(opts) ?? 'string';
    if (!entries.has(prefix)) {
      if (opts.name != null && !opts.create) throw new Error('MDB_NOTFOUND');
      if (
        opts.name != null &&
        [...entries.keys()].filter((k) => k.startsWith('.') && k.endsWith(':')).length >=
          this.#limit
      )
        throw new Error('MDB_DBS_FULL');
      if (opts.txn) opts.txn.view(undefined, true).set(prefix, Buffer.from(encoding));
      else {
        const write = this.data.begin();
        write.set(prefix, Buffer.from(encoding));
        this.data.finish(write, true);
      }
    } else if ((entries.get(prefix)!.toString() === 'uint32') !== !!opts.keyIsUint32)
      throw new Error('Invalid integer key mode');
    return new Dbi(this.data, prefix, encoding);
  }
  beginTxn(options: { readOnly?: boolean } = {}) {
    return new Txn(this.data, !!options.readOnly);
  }
  close() {
    this.data.close();
    this.#data = undefined;
  }
}
export = { Env, Txn, Dbi };
