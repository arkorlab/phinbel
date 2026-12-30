import { Readable, type Transform } from 'node:stream';

export type Chunks = AsyncIterable<Uint8Array> | Iterable<Uint8Array>;

// Couple the two ends even when the caller cancels the iterator or a
// generator fails. Readable.from and pipe handle backpressure in both hosts.
export async function* transform(source: Chunks, codec: Transform) {
  const input = Readable.from(source, { objectMode: false });
  input.on('error', (error) => codec.destroy(error));
  input.pipe(codec);
  try {
    for await (const chunk of codec) yield chunk as Buffer;
  } finally {
    input.destroy();
    codec.destroy();
  }
}
