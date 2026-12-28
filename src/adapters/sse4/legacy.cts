import crc = require('../crc.cjs');

type Input = string | Uint8Array;

function legacy(version: '1.0' | '1.1' | '2.0' | '2.1') {
  // The 1.x addon returned the raw accumulator. Standard CRC-32C inverts
  // the bits before and after each update, starting with 2.0.
  const checksum = version.startsWith('1.')
    ? (data: Input, seed = 0) => ~crc.crc32c(data, ~seed) >>> 0
    : crc.crc32c;

  class CRC32 {
    crc32: number;

    constructor(data?: Input, seed?: number) {
      this.crc32 = seed ?? 0;
      if (data) this.update(data);
    }

    update(data: Input) {
      this.crc32 = checksum(data, this.crc32);
      if (version !== '1.0') return this.crc32;
    }

    crc() {
      return this.crc32;
    }
  }

  // The convenience function accepted a seed only from 2.1 onwards.
  const calculate = version === '2.1' ? checksum : (data: Input) => checksum(data);
  return { CRC32, calculate };
}

export = legacy;
