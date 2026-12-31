import pako = require('pako');
import Bytes = require('../buffer.cjs');

type Options = { chunkSize?: number; windowBits?: number; to?: 'string' };
class Inflate {
  readonly windowBits: number;
  readonly chunkSize: number;
  result: Buffer | string | null = null;
  private readonly inflater: pako.Inflate;
  private readonly asString: boolean;
  private chunks: Uint8Array[] = [];
  constructor(options: Options = {}) {
    this.windowBits = options.windowBits ?? 15;
    this.chunkSize = options.chunkSize ?? 16384;
    this.asString = options.to === 'string';
    if (!Number.isSafeInteger(this.chunkSize) || this.chunkSize <= 0)
      throw new RangeError('Invalid inflate chunkSize');
    this.inflater = new pako.Inflate({ windowBits: this.windowBits, chunkSize: this.chunkSize });
    this.inflater.onData = (chunk) => this.chunks.push(chunk);
  }
  get err() {
    return this.inflater.err;
  }
  get msg() {
    return this.inflater.msg || null;
  }
  push(input: Uint8Array, flush: boolean | number = false) {
    if (this.inflater.ended) return;
    this.result = null;
    this.inflater.push(input, flush as boolean | pako.Z_FlushMode);
    if (this.err !== 0) {
      this.chunks = [];
      return;
    }
    if (flush || this.inflater.ended) {
      const result = Bytes.concat(this.chunks);
      this.result = this.asString ? result.toString() : result;
      this.chunks = [];
    }
  }
}
const constants = Object.fromEntries(Object.entries(pako).filter(([key]) => key.startsWith('Z_')));
export = {
  ...constants,
  Z_NO_COMPRESSION: 0,
  Z_BEST_SPEED: 1,
  Z_BEST_COMPRESSION: 9,
  Z_DEFAULT_COMPRESSION: -1,
  Z_VERSION_ERROR: -6,
  Z_BINARY: 0,
  Z_TEXT: 1,
  Z_ASCII: 1,
  Z_UNKNOWN: 2,
  Z_DEFLATED: 8,
  Z_NULL: 0,
  Inflate,
};
