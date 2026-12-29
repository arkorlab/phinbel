// Smithy 4.3 delegates to @smithy/core/serde, whose browser export
// condition applies to both CommonJS and ESM.
import { toUtf8 as decode } from '#phinbel/utf8';

import { toUint8Array as view } from './utf8-array.js';

export { fromUtf8 } from './utf8-array.js';

// @smithy/core 3.27+ preserves Uint8Array subclasses, including Buffer.
export function toUint8Array(input: string | ArrayBufferView | ArrayBuffer) {
  return input instanceof Uint8Array ? input : view(input);
}

export function toUtf8(input: string | Uint8Array) {
  return typeof input === 'string' ? input : decode(input);
}
