import Store = require('./store.cjs');

// Immutable byte strings make a shallow copy of the table sufficient for
// isolated readers and abortable writes. A path is locked until close().
class Tables {
  readonly file: Store;
  #entries?: Map<string, Buffer>;
  #writer?: Map<string, Buffer>;
  constructor(
    path: string,
    kind: 'lmdb' | 'node-lmdb',
    readonly readOnly = false,
  ) {
    this.file = new Store(path, kind);
    this.#entries = new Map(
      this.file.open({ createIfMissing: !readOnly }).map(([k, v]) => [k.toString(), v]),
    );
  }

  get entries() {
    if (!this.#entries) throw new Error('Database is closed');
    return this.#entries;
  }

  begin() {
    if (this.readOnly) throw new Error('Database is read-only');
    if (this.#writer) throw new Error('A write transaction is active');
    return (this.#writer = new Map(this.entries));
  }

  active(entries: Map<string, Buffer>) {
    if (entries !== this.#writer) throw new Error('Transaction has finished');
    return entries;
  }
  finish(entries: Map<string, Buffer>, commit: boolean) {
    if (entries !== this.#writer) throw new Error('Invalid write transaction');
    if (commit) this.#entries = entries;
    this.#writer = undefined;
  }

  close() {
    if (this.#writer) throw new Error('A write transaction is active');
    if (this.readOnly) this.file.release();
    else this.file.close(Array.from(this.entries, ([key, value]) => [Buffer.from(key), value]));
    this.#entries = undefined;
  }

  // A namespace is one UTF-8 database name followed by a separator. Store
  // the type separately from the keys so empty named databases survive.
  static prefix(name?: string | null) {
    return (name == null ? '' : '.' + Buffer.from(name).toString('hex')) + ':';
  }
  static drop(entries: Map<string, Buffer>, prefix: string) {
    for (const key of entries.keys()) if (key.startsWith(prefix)) entries.delete(key);
  }
  static uint32(value: unknown) {
    if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > 0xffffffff)
      throw new TypeError('Expected a uint32 key');
    const key = Buffer.alloc(4);
    key.writeUInt32BE(value);
    return key;
  }
}
export = Tables;
