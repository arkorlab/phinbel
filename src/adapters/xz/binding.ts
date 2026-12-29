import { Input, compress, decompress, type Options } from './core.js';
import { LZMAError } from './errors.js';
import { check, filter, preset } from './metadata.js';

export { versionString, versionNumber } from './core.js';
export { isXZ, parseFileIndex } from './metadata.js';

// Constants consumed by the published JS stream wrappers, not a global
// substitution for node-gyp-build.
export const STREAM_ENCODE = 1,
  STREAM_DECODE = 2;
// Legacy hasThreads() checks typeof STREAM_ENCODE_MT instead of HAS_THREADS_SUPPORT.
export const STREAM_ENCODE_MT = undefined;
export const HAS_THREADS_SUPPORT = false,
  BUFSIZ = 65536;
export const LZMA_RUN = 0,
  LZMA_SYNC_FLUSH = 1,
  LZMA_FULL_FLUSH = 2,
  LZMA_FINISH = 3;
export const LZMA_OK = 0,
  LZMA_STREAM_END = 1,
  LZMA_NO_CHECK = 2,
  LZMA_UNSUPPORTED_CHECK = 3,
  LZMA_GET_CHECK = 4,
  LZMA_MEM_ERROR = 5,
  LZMA_MEMLIMIT_ERROR = 6,
  LZMA_FORMAT_ERROR = 7,
  LZMA_OPTIONS_ERROR = 8,
  LZMA_DATA_ERROR = 9,
  LZMA_BUF_ERROR = 10,
  LZMA_PROG_ERROR = 11;
export const LZMA_TELL_NO_CHECK = 1,
  LZMA_TELL_UNSUPPORTED_CHECK = 2,
  LZMA_TELL_ANY_CHECK = 4,
  LZMA_CONCATENATED = 8;
export const LZMA_MODE_FAST = 1,
  LZMA_MODE_NORMAL = 2,
  LZMA_FILTERS_MAX = 4;
export const { DEFAULT: LZMA_PRESET_DEFAULT, EXTREME: LZMA_PRESET_EXTREME } = preset;
export const {
  NONE: LZMA_CHECK_NONE,
  CRC32: LZMA_CHECK_CRC32,
  CRC64: LZMA_CHECK_CRC64,
  SHA256: LZMA_CHECK_SHA256,
} = check;
export const {
  LZMA2: LZMA_FILTER_LZMA2,
  X86: LZMA_FILTER_X86,
  ARM: LZMA_FILTER_ARM,
  ARMTHUMB: LZMA_FILTER_ARMTHUMB,
  POWERPC: LZMA_FILTER_POWERPC,
  IA64: LZMA_FILTER_IA64,
  SPARC: LZMA_FILTER_SPARC,
} = filter;

type Result = [status: number, remainingInput: number, remainingOutput: number];

// Keep the package's own Xz/Unxz, pool, callbacks, counters and error types.
// The native binding drains into caller-owned buffers, possibly over many
// calls with no new input. Finishing twice must never repeat the last chunk.
export class LZMA {
  private input = new Input();
  private result?: Uint8Array;
  private closed = false;

  constructor(
    private mode: number,
    private opts: Options,
  ) {}

  codeSync(
    action: number,
    chunk: Uint8Array,
    offset: number,
    count: number,
    out: Uint8Array,
    start: number,
  ): Result {
    const capacity = out.length - start;
    if (this.closed) return [LZMA_PROG_ERROR, count, capacity];
    if (capacity <= 0) return [LZMA_OPTIONS_ERROR, count, 0];
    if (!this.result) {
      if (count) this.input.write(chunk.subarray(offset, offset + count));
      if (action !== LZMA_FINISH) return [LZMA_OK, 0, capacity];
      try {
        const fn = this.mode === STREAM_DECODE ? decompress : compress;
        this.result = fn(this.input.take(), this.opts);
      } catch (error) {
        return [error instanceof LZMAError ? error.errno : LZMA_DATA_ERROR, 0, capacity];
      }
    }
    const bytes = this.result.subarray(0, capacity);
    out.set(bytes, start);
    this.result = this.result.subarray(bytes.length);
    return [this.result.length ? LZMA_OK : LZMA_STREAM_END, 0, capacity - bytes.length];
  }

  code(...args: [...Parameters<LZMA['codeSync']>, (...result: Result) => void]) {
    const [action, chunk, offset, count, out, start, done] = args;
    queueMicrotask(() => done(...this.codeSync(action, chunk, offset, count, out, start)));
  }

  close() {
    this.closed = true;
    this.result = undefined;
    this.input = new Input();
  }
}

// Estimates use the same preset scale as the browser API. The memory
// occupied by input and output depends separately on the data supplied.
export function easyEncoderMemusage(level: number) {
  if (typeof level !== 'number') throw new TypeError('Expected a preset number argument');
  // The native API converts to uint32 and accepts only the EXTREME flag.
  const mib = [1.5, 2, 3, 4, 5, 6, 9, 17, 33, 64][level & ~preset.EXTREME];
  return mib === undefined ? 0xffffffff : mib * 1024 * 1024;
}
export function easyDecoderMemusage() {
  return 64 * 1024 * 1024;
}
