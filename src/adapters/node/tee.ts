import { deferred } from '../deferred.js';
import { invalid } from '../validation.js';

// A byte stream already gives its branches independent bytes. Leave its
// BYOB support to the runtime, including when the clone flag is set.
function isByteStream(stream: ReadableStream) {
  try {
    const reader = stream.getReader({ mode: 'byob' });
    reader.releaseLock();
    return true;
  } catch {
    return false;
  }
}

export function ReadableStreamTee<T>(stream: ReadableStream<T>, cloneForBranch2 = false) {
  if (!(stream instanceof ReadableStream)) throw invalid('stream must be a ReadableStream');
  if (typeof cloneForBranch2 !== 'boolean') throw invalid('cloneForBranch2 must be a boolean');
  if (stream.locked)
    throw Object.assign(new TypeError('ReadableStream is locked'), { code: 'ERR_INVALID_STATE' });
  if (!cloneForBranch2 || isByteStream(stream)) return stream.tee();

  // Copy before either consumer can mutate the chunk. Cloning downstream of
  // tee() would let a fast first branch change a slow second branch's data.
  const reader = stream.getReader();
  const controllers: (ReadableStreamDefaultController<T> | undefined)[] = [];
  const reasons: unknown[] = [];
  const cancelled = deferred<void>();
  let pending: Promise<void> | undefined;
  let finished = false;

  function fail(reason: unknown) {
    if (finished) return;
    finished = true;
    for (const controller of controllers) controller?.error(reason);
    cancelled.resolve();
  }
  void reader.closed.catch(fail);

  function pull() {
    return (pending ??= reader.read().then(({ done, value }) => {
      pending = undefined;
      if (finished) return;
      if (done) {
        finished = true;
        for (const controller of controllers) controller?.close();
        cancelled.resolve();
        return;
      }
      try {
        const copy = controllers[1] ? structuredClone(value) : value;
        controllers[0]?.enqueue(value);
        controllers[1]?.enqueue(copy);
      } catch (error) {
        fail(error);
        void reader.cancel(error).catch(() => {});
      }
    }, fail));
  }

  function branch(index: number) {
    return new ReadableStream<T>({
      start(controller) {
        controllers[index] = controller;
      },
      pull,
      cancel(reason) {
        controllers[index] = undefined;
        reasons[index] = reason;
        if (!controllers[1 - index] && !finished) {
          finished = true;
          void reader.cancel(reasons).then(cancelled.resolve, cancelled.reject);
        }
        return cancelled.promise;
      },
    });
  }
  return [branch(0), branch(1)] as const;
}
