import crc = require('../crc.cjs');

type Input = string | Uint8Array;

class CRC32 {
  crc32c: number;

  constructor(input?: Input, seed?: number) {
    this.crc32c = seed ?? 0;
    if (input) this.update(input);
  }

  update(input: Input) {
    this.crc32c = crc.crc32c(input, this.crc32c);
    return this;
  }

  crc() {
    return this.crc32c;
  }
}

const calculate = crc.crc32c;
const calculateInSoftware = calculate;

function isHardwareCrcSupported() {
  return false;
}

function calculateOnHardware(): never {
  throw new Error('Hardware CRC-32C not supported!');
}

export = { CRC32, calculate, calculateInSoftware, isHardwareCrcSupported, calculateOnHardware };
