import Bytes = require('./buffer.cjs');
import zstd = require('./zlib/zstd.js');

function convert(data: Uint8Array, operation: (input: Uint8Array) => Uint8Array) {
  if (!(data instanceof Uint8Array)) throw new TypeError("parameter 'data' must be a Uint8Array.");
  try {
    const result = operation(data);
    return Bytes.from(result.buffer, result.byteOffset, result.byteLength);
  } catch (error) {
    throw new Error('zstd: ' + (error instanceof Error ? error.message : String(error)));
  }
}

async function compress(data: Uint8Array, compressionLevel?: number | null) {
  if (compressionLevel != null && typeof compressionLevel !== 'number')
    throw new TypeError("parameter 'compressionLevel' must be a number.");
  // Level zero selects the default level in libzstd, raw blocks in zstdify.
  const level = Math.trunc(compressionLevel ?? 3) || 3;
  return convert(data, (input) => zstd.compress(input, { level }));
}

async function decompress(data: Uint8Array) {
  return convert(data, zstd.decompress);
}

export = { compress, decompress };
