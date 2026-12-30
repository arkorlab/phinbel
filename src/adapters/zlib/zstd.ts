import { compress as encode, type CompressOptions } from 'zstdify';

export { decompress } from 'zstdify';

// Share the codec without pulling streams or other compression formats
// into Workers that only import @mongodb-js/zstd.
export function compress(input: Uint8Array, options: CompressOptions) {
  try {
    return encode(input, options);
  } catch (error) {
    // zstdify 1.4 can reject its own entropy table when evaluating
    // incompressible data. Store valid raw blocks in that case only.
    if (!(error instanceof Error) || !error.message.startsWith('FSE readNCount:')) throw error;
    return encode(input, { ...options, level: 0 });
  }
}
