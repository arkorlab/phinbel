// Smithy 4.3 delegates to @smithy/core/serde, whose browser export
// condition applies to both CommonJS and ESM.
import { toUtf8 as decode } from '#phinbel/utf8';

export { fromUtf8, toUint8Array } from './utf8-array.js';

export function toUtf8(input: string | Uint8Array) {
  return typeof input === 'string' ? input : decode(input);
}
