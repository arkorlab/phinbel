export function invalidState(message: string) {
  return Object.assign(new TypeError(message), { code: 'ERR_INVALID_STATE' });
}

export function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

const encode = new TextEncoder();
export type Chunk = Uint8Array | string;
export function convert(chunks: Iterable<Chunk>) {
  return Array.from(chunks, (chunk) =>
    chunk instanceof Uint8Array ? chunk : encode.encode(String(chunk)),
  ).filter((chunk) => chunk.byteLength);
}

export type Pending = ReturnType<typeof deferred<void>> & { chunks: Uint8Array[] };

export async function enqueue(
  queue: Pending[],
  chunks: Uint8Array[],
  signal?: AbortSignal,
  onAbort?: () => void,
) {
  const pending = { chunks, ...deferred<void>() };
  const abort = () => {
    const index = queue.indexOf(pending);
    if (index < 0) return;
    queue.splice(index, 1);
    pending.reject(signal?.reason);
    onAbort?.();
  };
  queue.push(pending);
  signal?.addEventListener('abort', abort, { once: true });
  try {
    await pending.promise;
  } finally {
    signal?.removeEventListener('abort', abort);
  }
}
