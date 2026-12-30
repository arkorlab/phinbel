import type { EventEmitter } from 'node:events';

import { deferred } from '../../deferred.js';

type Result = IteratorResult<string, undefined>;
const done: Result = { done: true, value: undefined };

interface Lines extends EventEmitter {
  close(): void;
  pause(): void;
  resume(): void;
  closed: boolean;
  paused: boolean;
}

// Install listeners immediately. A generator that first subscribes on next()
// misses synchronous writes between creating the iterator and reading it.
export function iterator(lines: Lines): AsyncIterableIterator<string> {
  const buffer: string[] = [];
  const waiting: ReturnType<typeof deferred<Result>>[] = [];
  let ended = lines.closed;
  let paused = false;
  let failure: { reason: unknown } | undefined;

  function line(value: string) {
    const read = waiting.shift();
    if (read) read.resolve({ value, done: false });
    else {
      buffer.push(value);
      if (buffer.length > 1024 && !lines.paused) {
        paused = true;
        lines.pause();
      }
    }
  }
  function close() {
    ended = true;
    lines.removeListener('line', line);
    lines.removeListener('close', close);
    lines.removeListener('error', error);
    for (const read of waiting.splice(0)) read.resolve(done);
  }
  function error(reason: unknown) {
    const read = waiting.shift();
    if (read) read.reject(reason);
    else failure = { reason };
    close();
    lines.close();
  }
  if (!ended) {
    lines.on('line', line);
    lines.on('close', close);
    lines.on('error', error);
  }
  return {
    [Symbol.asyncIterator]() {
      return this;
    },
    async next() {
      if (buffer.length) {
        const value = buffer.shift()!;
        if (paused && !ended && buffer.length < 512) {
          paused = false;
          lines.resume();
        }
        return { value, done: false };
      }
      if (failure) {
        const { reason } = failure;
        failure = undefined;
        throw reason;
      }
      if (ended) return done;
      const read = deferred<Result>();
      waiting.push(read);
      return read.promise;
    },
    async return() {
      buffer.length = 0;
      failure = undefined;
      lines.close();
      return done;
    },
    async throw(reason: unknown) {
      buffer.length = 0;
      failure = undefined;
      lines.close();
      throw reason;
    },
  };
}
