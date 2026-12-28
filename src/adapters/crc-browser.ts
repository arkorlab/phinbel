// @node-rs/crc32's browser entry re-exports named ESM bindings from WASI.
import crc from './crc.cjs';

export const { crc32, crc32c } = crc;
