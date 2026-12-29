import { Buffer as NodeBuffer } from 'node:buffer';
import type { Transform } from 'node:stream';
import {
  constants as C,
  createBrotliCompress,
  createBrotliDecompress,
  createDeflate,
  createGzip,
  createGunzip,
  createInflate,
  createZstdCompress,
  createZstdDecompress,
  brotliCompressSync,
  brotliDecompressSync,
  deflateSync,
  gzipSync,
  gunzipSync,
  inflateSync,
  zstdCompressSync,
  zstdDecompressSync,
  type BrotliOptions,
  type ZlibOptions,
  type ZstdOptions,
} from 'node:zlib';

import { invalid, range } from './validation.js';
import { transform } from './zip/stream.js';

type Options = ZlibOptions & BrotliOptions & ZstdOptions;
type Batch = Uint8Array[] | null;
type Source = Iterable<Batch> | AsyncIterable<Batch>;
type Stream = (options: Options) => Transform;
type Sync = (input: Buffer, options: Options) => Buffer;

const Bytes = globalThis.Buffer ?? NodeBuffer;

// node:zlib/iter has different throughput defaults from node:zlib.
function settings(options: Options, kind?: 'deflate' | 'brotli'): Options {
  if (!options || typeof options !== 'object' || Array.isArray(options))
    throw invalid('Expected options');
  const result = {
    ...options,
    chunkSize: range('chunkSize', options.chunkSize ?? 65536, 64, 0x7fffffff),
    info: false,
  };
  if (kind === 'deflate')
    return { ...result, level: options.level ?? 4, memLevel: options.memLevel ?? 9 };
  if (kind === 'brotli') {
    result.params = {
      [C.BROTLI_PARAM_QUALITY]: 6,
      [C.BROTLI_PARAM_LGWIN]: 20,
      ...options.params,
    };
  }
  return result;
}

async function* flatten(source: Source, signal?: AbortSignal) {
  for await (const batch of source) {
    signal?.throwIfAborted();
    if (batch === null) break;
    yield* batch;
  }
}

// pull() passes batches and a final null flush. One codec instance owns the
// entire iteration, including any members that span multiple input batches.
function asynchronous(create: Stream, kind?: 'deflate' | 'brotli') {
  return (options: Options = {}) => {
    const args = settings(options, kind);
    return {
      async *transform(source: Source, { signal }: { signal?: AbortSignal } = {}) {
        signal?.throwIfAborted();
        const stream = create(args);
        const abort = () => stream.destroy(signal?.reason);
        signal?.addEventListener('abort', abort, { once: true });
        try {
          for await (const chunk of transform(flatten(source, signal), stream)) yield [chunk];
        } finally {
          signal?.removeEventListener('abort', abort);
        }
      },
    };
  };
}

// Public synchronous zlib APIs accept whole inputs. Own each batch before
// advancing its producer, which may refill the same underlying byte array.
function synchronous(convert: Sync, kind?: 'deflate' | 'brotli') {
  return (options: Options = {}) => {
    const args = settings(options, kind);
    return {
      *transform(source: Iterable<Batch>) {
        const chunks: Buffer[] = [];
        for (const batch of source) {
          if (batch === null) break;
          for (const chunk of batch) chunks.push(Bytes.from(chunk));
        }
        const result = convert(Bytes.concat(chunks), args);
        const size = args.chunkSize!;
        for (let i = 0; i < result.length; i += size) yield [result.subarray(i, i + size)];
      },
    };
  };
}

export const compressGzip = /* @__PURE__ */ asynchronous(createGzip, 'deflate');
export const compressDeflate = /* @__PURE__ */ asynchronous(createDeflate, 'deflate');
export const compressBrotli = /* @__PURE__ */ asynchronous(createBrotliCompress, 'brotli');
export const compressZstd = /* @__PURE__ */ asynchronous(createZstdCompress);
export const compressGzipSync = /* @__PURE__ */ synchronous(gzipSync, 'deflate');
export const compressDeflateSync = /* @__PURE__ */ synchronous(deflateSync, 'deflate');
export const compressBrotliSync = /* @__PURE__ */ synchronous(brotliCompressSync, 'brotli');
export const compressZstdSync = /* @__PURE__ */ synchronous(zstdCompressSync);
export const decompressGzip = /* @__PURE__ */ asynchronous(createGunzip);
export const decompressDeflate = /* @__PURE__ */ asynchronous(createInflate);
export const decompressBrotli = /* @__PURE__ */ asynchronous(createBrotliDecompress);
export const decompressZstd = /* @__PURE__ */ asynchronous(createZstdDecompress);
export const decompressGzipSync = /* @__PURE__ */ synchronous(gunzipSync);
export const decompressDeflateSync = /* @__PURE__ */ synchronous(inflateSync);
export const decompressBrotliSync = /* @__PURE__ */ synchronous(brotliDecompressSync);
export const decompressZstdSync = /* @__PURE__ */ synchronous(zstdDecompressSync);
