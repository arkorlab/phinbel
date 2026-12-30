import type { TransformOptions } from 'node:stream';
import type { BrotliOptions, ZlibOptions, ZstdOptions } from 'node:zlib';

import * as pako from 'pako';

import { invalid, range } from './validation.js';
export { invalid, range } from './validation.js';
import { brotliDecode, brotliEncode, BrotliEncoder } from './brotli.js';
import { codes, constants as C } from './constants.js';
import { partialMagic, zstdEnd } from './frames.js';
import { Buffer as StreamBuffer } from './stream.js';
import { compress, decompress } from './zstd.js';

export const Bytes = globalThis.Buffer ?? StreamBuffer;

export type Options = ZlibOptions & BrotliOptions & ZstdOptions & Omit<TransformOptions, 'flush'>;
export type Input = string | ArrayBuffer | ArrayBufferView;
export type Format =
  | 'Gzip'
  | 'Gunzip'
  | 'Unzip'
  | 'Deflate'
  | 'DeflateRaw'
  | 'Inflate'
  | 'InflateRaw'
  | 'BrotliCompress'
  | 'BrotliDecompress'
  | 'ZstdCompress'
  | 'ZstdDecompress';

export type Writer = (
  format: Format,
  options: Options,
  chunkSize: number,
  dictionary?: Uint8Array,
) => Write;
type Emit = (chunk: Uint8Array) => void;
// Only the convenience APIs collect a single result subject to maxOutputLength.
type Write = (input: Uint8Array, flush: number, emit: Emit, limit?: number) => number;

export function tooLarge(limit: number) {
  return Object.assign(new RangeError('Cannot create a Buffer larger than ' + limit + ' bytes'), {
    code: 'ERR_BUFFER_TOO_LARGE',
  });
}

export function bytes(value: Input) {
  if (typeof value === 'string') return Bytes.from(value);
  if (ArrayBuffer.isView(value))
    return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  throw invalid('Expected a string, ArrayBuffer or ArrayBuffer view');
}

function failure(errno: number, message: string) {
  return Object.assign(new Error(message), { code: codes[errno], errno });
}

function trailing() {
  return Object.assign(new Error('Trailing junk found after the end of the compressed stream'), {
    code: 'ERR_TRAILING_JUNK_AFTER_STREAM_END',
  });
}

// The low-level interface exposes exactly how many bytes each write consumed
// and produced. Ordinary writes must also emit partial output (even a header),
// without forcing a sync flush or waiting for an entire chunk to fill.
export const zlibWriter: Writer = (format, options, chunkSize, dictionary) => {
  const raw = format.endsWith('Raw');
  const encode = format === 'Gzip' || format.startsWith('Deflate');
  const bits =
    options.windowBits === 0 && !encode && !raw
      ? 15
      : range('windowBits', options.windowBits ?? 15, format === 'Gzip' ? 9 : 8, 15);
  const level = range('level', options.level ?? -1, -1, 9);
  const memLevel = range('memLevel', options.memLevel ?? 8, 1, 9);
  const strategy = range('strategy', options.strategy ?? 0, 0, 4) as pako.Z_Strategy;
  const windowBits = raw
    ? -(encode && bits === 8 ? 9 : bits)
    : bits + (format === 'Unzip' ? 32 : format === 'Gzip' || format === 'Gunzip' ? 16 : 0);
  const s = new pako.ZStream();
  const empty = new Uint8Array();
  s.output = new Uint8Array(chunkSize);
  const start = () => {
    const status = encode
      ? pako.zlibDeflateInit2(s, level, 8, windowBits, memLevel, strategy)
      : pako.zlibInflateInit2(s, windowBits);
    if (status !== C.Z_OK) throw failure(status, s.msg);
    // Wrapped inflate only requests its dictionary after reading the header.
    if (dictionary && format !== 'Gzip' && (encode || raw)) {
      const set = encode ? pako.zlibDeflateSetDictionary : pako.zlibInflateSetDictionary;
      const result = set(s, dictionary);
      if (result !== C.Z_OK) throw failure(result, s.msg);
    }
  };
  start();
  const process = encode ? pako.zlibDeflate : pako.zlibInflate;
  let gzip = format === 'Unzip' ? undefined : format === 'Gunzip';
  let finished = false;
  return (data, flush, emit) => {
    s.input = data;
    s.next_in = 0;
    s.avail_in = data.length;
    for (;;) {
      if (finished) {
        if (!s.avail_in) break;
        if (options.rejectGarbageAfterEnd) throw trailing();
        // Gunzip and Unzip accept concatenated gzip members and zero padding,
        // including when the next member starts at a new write boundary.
        if (!gzip || !data[s.next_in]) break;
        start();
        finished = false;
      }
      if (gzip === undefined && s.avail_in) gzip = data[s.next_in] === 0x1f;
      s.next_out = 0;
      s.avail_out = chunkSize;
      const status = process(s, flush as pako.Z_FlushMode);
      if (
        status === C.Z_NEED_DICT &&
        dictionary &&
        pako.zlibInflateSetDictionary(s, dictionary) === C.Z_OK
      )
        continue;
      if (status !== C.Z_OK && status !== C.Z_BUF_ERROR && status !== C.Z_STREAM_END)
        throw failure(status, s.msg || codes[status]);
      if (s.next_out) emit(s.output.subarray(0, s.next_out));
      if (status === C.Z_STREAM_END) {
        if (encode) pako.zlibDeflateEnd(s);
        else pako.zlibInflateEnd(s);
        finished = true;
        continue;
      }
      if (!s.avail_out) continue;
      if (flush === C.Z_FINISH) throw failure(C.Z_BUF_ERROR, 'unexpected end of file');
      break;
    }
    s.input = empty;
    return s.next_in;
  };
};

// The frame decoders and Zstandard encoder need complete input. Copy
// accepted writes because callers may reuse a chunk after its callback.
function buffered(
  format: Format,
  options: Options,
  convert: (
    input: Uint8Array,
    end: boolean,
    limit?: number,
  ) => Uint8Array | { output: Uint8Array; consumed: number },
): Write {
  const chunks: Buffer[] = [];
  const finish = format === 'BrotliDecompress' ? C.BROTLI_OPERATION_FINISH : C.ZSTD_e_end;
  let completed = false;
  return (data, flush, emit, limit) => {
    if (flush !== finish && !(format === 'ZstdCompress' && flush === C.ZSTD_e_flush)) {
      if (data.length) chunks.push(Bytes.from(data));
      return data.length;
    }
    if (!chunks.length && !data.length && completed) return 0;
    const input = chunks.length ? Bytes.concat([...chunks, data]) : data;
    chunks.length = 0;
    let result: ReturnType<typeof convert>;
    try {
      result = convert(input, flush === finish, limit);
    } catch (error) {
      const message = (error as Error).message;
      if (limit && /exceeds (?:limit|maxSize)/.test(message)) throw tooLarge(limit);
      if (!input.length || /Brotli error code: -(13|16)$/.test(message))
        throw failure(C.Z_BUF_ERROR, 'unexpected end of file');
      if (format === 'ZstdDecompress') {
        if (/truncated/i.test(message) && (input.length >= 4 || partialMagic(input)))
          throw failure(C.Z_BUF_ERROR, 'unexpected end of file');
        const code =
          input.length < 4 || message.includes('magic')
            ? 'ZSTD_error_prefix_unknown'
            : /checksum/i.test(message)
              ? 'ZSTD_error_checksum_wrong'
              : 'ZSTD_error_corruption_detected';
        throw Object.assign(new Error(message), { code, errno: C[code] });
      }
      throw failure(C.Z_DATA_ERROR, message);
    }
    // Earlier writes counted the entire buffered input. Discount any
    // unconsumed suffix here even if it arrived before the final write.
    let unused = 0;
    if ('consumed' in result && result.consumed < input.length) {
      if (options.rejectGarbageAfterEnd) throw trailing();
      if (format !== 'ZstdDecompress' || !partialMagic(input.subarray(result.consumed)))
        unused = input.length - result.consumed;
    }
    emit('output' in result ? result.output : result);
    completed = flush === finish;
    return data.length - unused;
  };
}

export const brotliWriter: Writer = (format, options, _chunkSize, dictionary) => {
  if (format === 'BrotliDecompress')
    return buffered(format, options, (input, _end, limit) => {
      let consumed = 0;
      const output = brotliDecode(input, {
        maxOutputSize: limit,
        customDictionary: dictionary,
        onEnd: (position) => {
          consumed = position;
        },
      });
      return { output, consumed };
    });
  const params = options.params ?? {};
  const settings = {
    quality: Number(params[C.BROTLI_PARAM_QUALITY] ?? 11),
    mode: Number(params[C.BROTLI_PARAM_MODE] ?? 0),
    lgwin: Number(params[C.BROTLI_PARAM_LGWIN] ?? 22),
    sizeHint: Number(params[C.BROTLI_PARAM_SIZE_HINT] ?? 0),
  };
  let encoder: BrotliEncoder | undefined;
  return (data, flush, emit) => {
    if (!encoder && flush === C.BROTLI_OPERATION_FINISH) emit(brotliEncode(data, settings));
    else {
      encoder ??= new BrotliEncoder(settings);
      if (data.length) emit(encoder.update(data));
      if (flush === C.BROTLI_OPERATION_FINISH) emit(encoder.finish());
    }
    return data.length;
  };
};

// Node 24.10 decodes only the first frame of a concatenated stream.
// When a caller requires output before the final size is known, emit raw
// blocks inside one open Zstandard frame (RFC 8878, sections 3.1.1.1–2).
function openZstdFrame(checksum: boolean) {
  const history = checksum ? ([] as Buffer[]) : undefined;
  let first = true;
  return (input: Uint8Array, end: boolean) => {
    const blocks: Uint8Array[] = [];
    if (first) {
      // Magic, no content size, optional checksum, 128 KiB window.
      blocks.push(Uint8Array.of(0x28, 0xb5, 0x2f, 0xfd, checksum ? 4 : 0, 0x38));
      first = false;
    }
    if (input.length) history?.push(Bytes.from(input));
    for (let pos = 0; pos < input.length; pos += 131072) {
      const block = input.subarray(pos, pos + 131072);
      const header = block.length << 3;
      blocks.push(Uint8Array.of(header, header >>> 8, header >>> 16), block);
    }
    if (end) {
      blocks.push(Uint8Array.of(1, 0, 0)); // Empty final block.
      // Only checksummed streaming needs to retain the flushed input.
      // Use the codec's frame checksum, which covers the uncompressed bytes.
      if (history) {
        const frame = compress(Bytes.concat(history), { level: 0, checksum: true });
        blocks.push(frame.subarray(-4));
        history.length = 0;
      }
    }
    return Bytes.concat(blocks);
  };
}

export const zstdWriter: Writer = (format, options, _chunkSize, dictionary) => {
  if (format === 'ZstdDecompress')
    return buffered(format, options, (input, _end, limit) => {
      const consumed = zstdEnd(input);
      const output = decompress(input.subarray(0, consumed), { maxSize: limit, dictionary });
      return { output, consumed };
    });
  const params = options.params ?? {};
  const settings = {
    level: Number(params[C.ZSTD_c_compressionLevel]) || 3,
    checksum: Boolean(params[C.ZSTD_c_checksumFlag]),
    noDictId: params[C.ZSTD_c_dictIDFlag] != null && !params[C.ZSTD_c_dictIDFlag],
    dictionary,
  };
  let frame: ReturnType<typeof openZstdFrame> | undefined;
  return buffered(format, options, (input, end) => {
    if (!end) frame ??= openZstdFrame(settings.checksum);
    if (frame) return frame(input, end);
    return compress(input, settings);
  });
};

export function codec(writer: Writer, format: Format, options: Options) {
  const chunkSize = range('chunkSize', options.chunkSize ?? C.Z_DEFAULT_CHUNK, 64, 0x7fffffff);
  const framed = format.startsWith('Brotli') || format.startsWith('Zstd');
  const maxFlush = format.startsWith('Brotli') ? 3 : framed ? 2 : 5;
  const flush = range('flush', options.flush ?? 0, 0, maxFlush);
  let finish = range('finishFlush', options.finishFlush ?? (framed ? 2 : C.Z_FINISH), 0, maxFlush);
  if (framed) {
    for (const value of Object.values(options.params ?? {})) {
      if (typeof value !== 'number' && typeof value !== 'boolean')
        throw invalid('Expected a number or boolean compression parameter');
    }
    // A frame decoder must see the final input even for non-default flush
    // settings. A Brotli compressor can only emit a complete final block.
    if (format.endsWith('Decompress') || (format === 'BrotliCompress' && finish === 1))
      finish = C.BROTLI_OPERATION_FINISH;
  }
  const limit = range(
    'maxOutputLength',
    options.maxOutputLength ?? 0x7fffffff,
    1,
    Number.MAX_SAFE_INTEGER,
  );
  if (typeof options.dictionary === 'string') throw invalid('dictionary must be a buffer or view');
  const dictionary = options.dictionary === undefined ? undefined : bytes(options.dictionary);
  const write = writer(format, options, chunkSize, dictionary);
  return { write, flush, finish, maxFlush, limit, chunkSize };
}
