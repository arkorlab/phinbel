import { deferred } from '../deferred.js';
import { invalid, range } from '../validation.js';
import { abortError, checkSignal, invalidValue } from './common.js';

type Task = (...args: unknown[]) => unknown;
type Deferred = ReturnType<typeof deferred<unknown>>;
interface DebounceOptions {
  signal?: AbortSignal;
  leading?: boolean;
  rejectOnCancel?: boolean;
}
interface ThrottleOptions {
  signal?: AbortSignal;
  concurrency?: number;
  maxPending?: number;
  overflow?: 'queue' | 'drop';
  strict?: boolean;
}

function validate(fn: Task, name: string, delay: number, options: object) {
  if (typeof fn !== 'function') throw invalid('fn must be a function');
  range(name, delay, 0, 0x7fffffff);
  if (!options || typeof options !== 'object' || Array.isArray(options))
    throw invalid('options must be an object');
}

// Workers return numeric timer IDs. In Node, also honor ref/unref across
// cancellations and future windows.
function timeout(callback: () => void) {
  let handle: ReturnType<typeof setTimeout> | undefined;
  let ref = true;
  function clear() {
    if (handle !== undefined) clearTimeout(handle);
    handle = undefined;
  }
  return {
    clear,
    get armed() {
      return handle !== undefined;
    },
    start(ms: number) {
      clear();
      handle = setTimeout(() => {
        handle = undefined;
        callback();
      }, ms);
      if (!ref) handle.unref?.();
    },
    ref(value: boolean) {
      ref = value;
      if (ref) handle?.ref?.();
      else handle?.unref?.();
    },
  };
}

// A long-lived signal must not retain an idle wrapper or the user callback.
// Future calls still inspect signal.aborted before scheduling work.
function cancellation(signal: AbortSignal | undefined, cancel: (reason: unknown) => void) {
  const abort = () => cancel(signal?.reason);
  return {
    listen: () => signal?.addEventListener('abort', abort, { once: true }),
    remove: () => signal?.removeEventListener('abort', abort),
  };
}

function decorate<T extends Task & { cancel(reason?: unknown): void }>(
  wrapper: T,
  fn: Task,
  timer: ReturnType<typeof timeout>,
  queue: Deferred[],
) {
  const callable = Object.assign(wrapper, {
    ref() {
      timer.ref(true);
      return callable;
    },
    unref() {
      timer.ref(false);
      return callable;
    },
  });
  return Object.defineProperties(callable, {
    name: { value: fn.name, configurable: true },
    length: { value: fn.length, configurable: true },
    pending: { get: () => queue.at(-1)?.promise ?? null },
    pendingCount: { get: () => queue.length },
  });
}

async function invoke(fn: Task, receiver: Task, args: unknown[]) {
  return fn.apply(receiver, args);
}

function reject(queue: Deferred[], error: Error) {
  for (const call of queue.splice(0)) {
    call.promise.catch(() => {});
    call.reject(error);
  }
}

function rejected(error: Error) {
  const promise = Promise.reject(error);
  promise.catch(() => {});
  return promise;
}

export function debounce(fn: Task, wait: number, options: DebounceOptions = {}) {
  validate(fn, 'wait', wait, options);
  const { leading = false, rejectOnCancel = false, signal } = options;
  if (typeof leading !== 'boolean' || typeof rejectOnCancel !== 'boolean')
    throw invalid('leading and rejectOnCancel must be booleans');
  checkSignal(signal);
  if (signal?.aborted) throw abortError(signal.reason);
  const queue: Deferred[] = [];
  let latest: unknown[] = [];
  const timer = timeout(flush);
  const abort = cancellation(signal, cancel);
  function run(...args: unknown[]) {
    if (signal?.aborted) return rejected(abortError(signal.reason));
    const first = !timer.armed;
    if (first) abort.listen();
    timer.start(wait);
    // Arm the window before calling user code, including recursive calls.
    if (first && leading) return invoke(fn, run, args);
    if (rejectOnCancel && queue.length)
      reject(queue, abortError(undefined, 'The debounced call was superseded'));
    latest = args;
    const call = deferred<unknown>();
    queue.push(call);
    return call.promise;
  }
  function flush() {
    if (!queue.length) {
      if (!timer.armed) abort.remove();
      return;
    }
    timer.clear();
    abort.remove();
    const calls = queue.splice(0);
    const args = latest;
    latest = [];
    const result = invoke(fn, run, args);
    for (const call of calls) call.resolve(result);
  }
  function cancel(reason?: unknown) {
    timer.clear();
    abort.remove();
    latest = [];
    reject(queue, abortError(reason));
  }
  return decorate(Object.assign(run, { cancel, flush }), fn, timer, queue);
}

export function throttle(fn: Task, limit: number, interval: number, options: ThrottleOptions = {}) {
  if (typeof fn !== 'function') throw invalid('fn must be a function');
  range('limit', limit, 1, Number.MAX_SAFE_INTEGER);
  validate(fn, 'interval', interval, options);
  const {
    concurrency = Infinity,
    maxPending = Infinity,
    overflow = 'queue',
    signal,
    strict = false,
  } = options;
  if (concurrency !== Infinity) range('concurrency', concurrency, 1, Number.MAX_SAFE_INTEGER);
  if (maxPending !== Infinity) range('maxPending', maxPending, 0, Number.MAX_SAFE_INTEGER);
  if (overflow !== 'queue' && overflow !== 'drop') throw invalidValue('overflow');
  if (typeof strict !== 'boolean') throw invalid('strict must be a boolean');
  checkSignal(signal);
  if (signal?.aborted) throw abortError(signal.reason);

  const queue: (Deferred & { args: unknown[] })[] = [];
  const timer = timeout(drain);
  const abort = cancellation(signal, cancel);
  let active = 0;
  let remaining = limit;
  let end = 0;
  const starts: number[] = [];

  // Consume capacity only when the function actually starts. A full
  // concurrency pool wakes on settlement and needs no polling timer.
  function delay(now: number) {
    if (!interval) return 0;
    if (!strict) return remaining ? 0 : Math.max(0, end - now);
    while (starts.length && starts[0] + interval <= now) starts.shift();
    return starts.length < limit ? 0 : starts[0] + interval - now;
  }
  function start(now: number, args: unknown[]) {
    if (interval && strict) starts.push(now);
    else {
      if (now >= end) {
        end = now + interval;
        remaining = limit;
      }
      remaining--;
    }
    active++;
    const result = invoke(fn, run, args);
    result.then(settled, settled);
    return result;
  }
  function settled() {
    active--;
    drain();
  }
  function drain() {
    while (queue.length && active < concurrency) {
      const now = performance.now();
      const ms = delay(now);
      if (ms) {
        if (!timer.armed) timer.start(Math.ceil(ms));
        return;
      }
      const call = queue.shift()!;
      if (!queue.length) abort.remove();
      call.resolve(start(now, call.args));
    }
  }
  function hasImmediateCapacity() {
    return !signal?.aborted && !queue.length && active < concurrency && !delay(performance.now());
  }
  function run(...args: unknown[]) {
    if (signal?.aborted) return rejected(abortError(signal.reason));
    if (hasImmediateCapacity()) return start(performance.now(), args);
    if (overflow === 'drop' || queue.length >= maxPending)
      return rejected(
        Object.assign(new Error('The call was dropped by the throttled function'), {
          code: 'ERR_THROTTLED',
        }),
      );
    const call = deferred<unknown>();
    if (!queue.length) abort.listen();
    queue.push({ ...call, args });
    drain();
    return call.promise;
  }
  function cancel(reason?: unknown) {
    timer.clear();
    abort.remove();
    starts.length = 0;
    end = 0;
    remaining = limit;
    reject(queue, abortError(reason));
  }
  Object.defineProperty(run, 'activeCount', { get: () => active });
  return decorate(Object.assign(run, { cancel, hasImmediateCapacity }), fn, timer, queue);
}
