import {
  from as normalize,
  fromSync as normalizeSync,
  toAsyncStreamable,
  toStreamable,
  type ByteStreamReadable,
  type ToAsyncStreamable,
  type ToStreamable,
} from 'new-streams';

import { invalid } from '../validation.js';

type SyncInput = Parameters<typeof normalizeSync>[0] | ToStreamable;
type Input = Parameters<typeof normalize>[0] | ToStreamable | ToAsyncStreamable;

const normalized = new WeakSet<ByteStreamReadable>();
export function mark<T extends ByteStreamReadable>(source: T) {
  normalized.add(source);
  return source;
}

// new-streams dispatches these protocols on nested chunks. Node dispatches
// them on top-level sources as well, even if they are already iterable.
export function from(input: Input): ByteStreamReadable {
  if (input == null) throw invalid('Expected a stream source');
  if (normalized.has(input as ByteStreamReadable)) return input as ByteStreamReadable;
  if (typeof input === 'object') {
    if (toAsyncStreamable in input) {
      try {
        const result = input[toAsyncStreamable]();
        if (result instanceof Promise)
          return mark(
            (async function* () {
              yield* from((await result) as Input);
            })(),
          );
        return from(result as Input);
      } catch (cause) {
        // Newer Node Readables expose a throwing protocol method even
        // when the experimental flag is off. Their iterator still works.
        if (
          (cause as NodeJS.ErrnoException)?.code !== 'ERR_STREAM_ITER_MISSING_FLAG' ||
          !(Symbol.asyncIterator in input)
        )
          throw cause;
        return mark(normalize(input as AsyncIterable<Uint8Array>));
      }
    }
    if (toStreamable in input) return from(input[toStreamable]() as Input);
  }
  return mark(normalize(input));
}

export function fromSync(input: SyncInput): ReturnType<typeof normalizeSync> {
  if (input == null) throw invalid('Expected a synchronous stream source');
  if (typeof input === 'object' && toStreamable in input)
    return fromSync(input[toStreamable]() as SyncInput);
  return normalizeSync(input);
}
