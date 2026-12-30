export { brotliEncode, BrotliEncoder } from 'brotli-lib';
export function brotliDecode(
  input: Uint8Array,
  options: {
    maxOutputSize?: number;
    customDictionary?: Uint8Array;
    onEnd: (consumed: number) => void;
  },
): Uint8Array;
