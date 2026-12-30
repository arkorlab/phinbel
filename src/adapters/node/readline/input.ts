import { deferred } from '../../deferred.js';
import { invalid } from '../../validation.js';

type Chunk = string | Uint8Array;
export type Input =
  | NodeJS.ReadableStream
  | AsyncIterable<Chunk>
  | Iterable<Chunk>
  | ReadableStream<Chunk>;

interface Sink {
  data(chunk: Chunk): void;
  error(reason: unknown): void;
  end(): void;
}

export function source(input: Input, sink: Sink) {
  if (!input || typeof input !== 'object') throw invalid('input must be a readable stream');
  if ('on' in input && typeof input.on === 'function') {
    const stream = input as NodeJS.ReadableStream & {
      setRawMode?(enabled: boolean): void;
      readableEnded?: boolean;
    };
    return {
      start(terminal: boolean) {
        if (terminal) stream.setRawMode?.(true);
        stream.on('error', sink.error);
        stream.on('end', sink.end);
        stream.on('close', sink.end);
        stream.on('data', sink.data);
        if (stream.readableEnded) queueMicrotask(sink.end);
        else stream.resume();
      },
      pause() {
        stream.pause();
      },
      resume() {
        stream.resume();
      },
      stop(terminal: boolean) {
        stream.removeListener('data', sink.data);
        stream.removeListener('error', sink.error);
        stream.removeListener('end', sink.end);
        stream.removeListener('close', sink.end);
        if (terminal) stream.setRawMode?.(false);
      },
    };
  }

  // A Web reader can be cancelled even while read() is pending. Returning
  // a generic async iterator might wait for another chunk before releasing it.
  let iterator: AsyncIterator<Chunk> | Iterator<Chunk>;
  if ('getReader' in input) {
    const reader = input.getReader();
    iterator = {
      async next() {
        const { done, value } = await reader.read();
        if (done) {
          reader.releaseLock();
          return { done: true, value: undefined };
        }
        return { done: false, value };
      },
      async return() {
        try {
          await reader.cancel();
        } finally {
          reader.releaseLock();
        }
        return { done: true, value: undefined };
      },
    };
  } else if (Symbol.asyncIterator in input) iterator = input[Symbol.asyncIterator]();
  else if (Symbol.iterator in input) iterator = input[Symbol.iterator]();
  else throw invalid('input must be a readable stream');

  let stopped = false;
  let gate: ReturnType<typeof deferred<void>> | undefined;
  function resume() {
    gate?.resolve();
    gate = undefined;
  }
  async function finish() {
    // A synchronous iterator can throw before returning a promise. Keep
    // close notifications independent of both kinds of cleanup failure.
    try {
      await iterator.return?.();
    } catch {
      // The consumer has already closed the input.
    }
  }
  async function pump() {
    // Subscribe before a synchronous first next() can throw. Otherwise the
    // constructor emits an error before the caller can obtain an iterator.
    await Promise.resolve();
    while (!stopped) {
      while (gate && !stopped) await gate.promise;
      if (stopped) break;
      let item;
      try {
        item = await iterator.next();
      } catch (error) {
        if (!stopped) {
          try {
            sink.error(error);
          } finally {
            sink.end();
          }
        }
        return;
      }
      if (stopped) break;
      if (item.done) {
        stopped = true;
        sink.end();
        return;
      }
      while (gate && !stopped) await gate.promise;
      if (!stopped) sink.data(item.value);
    }
  }
  return {
    start() {
      void pump();
    },
    pause() {
      if (!stopped) gate ??= deferred<void>();
    },
    resume,
    stop() {
      if (stopped) return;
      stopped = true;
      resume();
      void finish();
    },
  };
}
