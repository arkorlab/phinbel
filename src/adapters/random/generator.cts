import csprng = require('../csprng.cjs');

// random-bytes and uid-safe expose a Promise, a callback and a .sync method.
// Invalid sizes reject the Promise but throw for the other two forms.
function generator<T>(convert: (bytes: Buffer) => T) {
  function sync(size: number) {
    return convert(csprng.random(size));
  }

  function generate(size: number, callback?: (error: null, result: T) => void) {
    if (callback === undefined) return new Promise<T>((resolve) => resolve(sync(size)));
    if (typeof callback !== 'function') throw new TypeError('argument callback must be a function');
    const result = sync(size);
    queueMicrotask(() => callback(null, result));
  }

  generate.sync = sync;
  return generate;
}

export = generator;
