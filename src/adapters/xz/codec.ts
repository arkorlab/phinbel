// Prebundle only the portable codec and its checksums. The package's CLI,
// Node dependencies and minimum Node version do not apply to the Worker.
import { lzma, LimitError } from '@agntn/compressions/lzma';

export function encode(input: Uint8Array, level: number, check: string) {
  return lzma.compress(input, { container: 'xz', level, check });
}

export function decode(input: Uint8Array, limit?: number) {
  try {
    const { bytes, details } = lzma.decompress(input, { container: 'xz', limit });
    if (details.trailing) throw new Error('Trailing data after XZ stream');
    return bytes;
  } catch (error) {
    if (error instanceof LimitError) return;
    throw error;
  }
}
