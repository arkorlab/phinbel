import Store = require('./store.cjs');

const MemDown = require('../portable/memdown.cjs');
type Callback = (error?: unknown) => void;
function complete(callback: Callback, operation: () => void) {
  queueMicrotask(() => {
    try {
      operation();
    } catch (error) {
      callback(error);
      return;
    }
    callback();
  });
}

// Preserve the legacy callback and callable constructor API used by LevelUP.
class LevelDOWN extends MemDown {
  readonly #file: Store;
  constructor(readonly location: string) {
    super();
    this.#file = new Store(location);
    Object.assign(this.supports, { createIfMissing: true, errorIfExists: true });
  }

  _open(options: Parameters<Store['open']>[0], callback: Callback) {
    complete(callback, () => {
      const rows = this.#file.open(options);
      try {
        let tree = new MemDown()._store;
        for (const [key, value] of rows) tree = tree.insert(key, value);
        this._store = tree;
      } catch (error) {
        this.#file.release();
        throw error;
      }
    });
  }

  _close(callback: Callback) {
    complete(callback, () => {
      const rows: [Buffer, Buffer][] = [];
      this._store.forEach((key: Buffer, value: Buffer) => {
        rows.push([key, value]);
      });
      this.#file.close(rows);
    });
  }

  static destroy(location: string, callback: Callback) {
    complete(callback, () => Store.destroy(location));
  }
}

export = new Proxy(LevelDOWN, { apply: (ctor, _self, args) => new ctor(args[0]) });
