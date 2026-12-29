import csprng = require('../csprng.cjs');

// randombytes is synchronous by default. Its browser build schedules the
// callback through process.nextTick, which a plain Worker doesn't provide.
function randomBytes(size: number, callback?: (error: null, bytes: Buffer) => void) {
  if (callback !== undefined && typeof callback !== 'function')
    throw new TypeError('Expected a callback function');
  const bytes = csprng.random(size);
  if (!callback) return bytes;
  queueMicrotask(() => callback(null, bytes));
}

export = randomBytes;
