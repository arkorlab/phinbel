import Store = require('./store.cjs');

const { MemoryLevel } = require('../portable/memory-level.cjs');

class ClassicLevel extends MemoryLevel {
  readonly location: string;
  readonly #store: Store;

  constructor(location: string, options?: object) {
    super({ ...options, storeEncoding: 'buffer' });
    this.location = location;
    this.#store = new Store(location);
    Object.assign(this.supports, { createIfMissing: true, errorIfExists: true });
  }

  async _open(options: Parameters<Store['open']>[0]) {
    const entries = this.#store.open(options);
    try {
      await super._clear({ limit: -1 });
      await super._batch(entries.map(([key, value]) => ({ type: 'put', key, value })));
    } catch (error) {
      this.#store.release();
      throw error;
    }
  }

  async _close() {
    // AbstractLevel has already closed its public iterators at this point.
    // Read the backing tree in its original byte encoding.
    const rows: [Buffer, Buffer][] = [];
    try {
      const iter = super._iterator({ keys: true, values: true, limit: -1, reverse: false });
      try {
        for (let row; (row = await iter._next());) rows.push(row);
      } finally {
        await iter.close();
      }
    } catch (error) {
      this.#store.release();
      throw error;
    }
    this.#store.close(rows);
  }

  async approximateSize(start: unknown, end: unknown, options?: { keyEncoding?: string }) {
    if (arguments.length < 2) throw new TypeError('Expected start and end');
    const encoding = this.keyEncoding(options?.keyEncoding);
    let size = 0;
    for await (const [key, value] of this.iterator({
      gte: encoding.encode(start),
      lt: encoding.encode(end),
      keyEncoding: 'buffer',
      valueEncoding: 'buffer',
    }))
      size += key.length + value.length;
    return size;
  }

  static async destroy(location: string) {
    Store.destroy(location);
  }
}

export = { ClassicLevel };
