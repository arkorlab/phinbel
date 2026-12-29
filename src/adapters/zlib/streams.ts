import {
  pull as pipeline,
  pullSync as pipelineSync,
  toStreamable,
  toAsyncStreamable,
  broadcastProtocol,
  shareProtocol,
  shareSyncProtocol,
  drainableProtocol,
  type ConsumeOptions,
  type ConsumeSyncOptions,
  type MergeOptions,
  type Transform,
  type SyncTransform,
  type PullOptions,
} from 'new-streams';
import * as consumers from 'new-streams/dist/consumers.js';

import { broadcast, duplex, push } from './iter/channel.js';
import { pipeTo, pipeToSync } from './iter/pipe.js';
import { share, shareSync } from './iter/share.js';
import { from, fromSync, mark } from './iter/source.js';
import { range } from './validation.js';

export { Broadcast } from './iter/channel.js';
export { Share, SyncShare } from './iter/share.js';
export { broadcast, share, shareSync };
export {
  fromReadable,
  fromWritable,
  toReadable,
  toReadableSync,
  toWritable,
} from './iter/classic.js';
export {
  pipeTo,
  pipeToSync,
  push,
  duplex,
  from,
  fromSync,
  toStreamable,
  toAsyncStreamable,
  broadcastProtocol,
  shareProtocol,
  shareSyncProtocol,
  drainableProtocol,
};
export const { tap, tapSync, ondrain } = consumers;

type Input = Parameters<typeof from>[0];
type SyncInput = Parameters<typeof fromSync>[0];

// A Uint8Array is a single byte chunk, even though it also implements
// Iterable<number>. Normalize byte inputs before running the pipeline.
export function pull(source: Input, ...args: (Transform | PullOptions)[]) {
  return mark(pipeline(from(source), ...args));
}
export function pullSync(source: SyncInput, ...args: SyncTransform[]) {
  return pipelineSync(fromSync(source), ...args);
}

function rethrow(cause: unknown): never {
  if (cause instanceof RangeError && cause.message.startsWith('Stream exceeded byte limit'))
    throw Object.assign(cause, { code: 'ERR_OUT_OF_RANGE' });
  throw cause;
}

function consumer<T, O>(read: (source: ReturnType<typeof from>, options?: O) => Promise<T>) {
  return async (source: Input, options?: O) => read(from(source), options).catch(rethrow);
}
function consumerSync<T, O>(read: (source: ReturnType<typeof fromSync>, options?: O) => T) {
  return (source: SyncInput, options?: O) => {
    try {
      return read(fromSync(source), options);
    } catch (cause) {
      rethrow(cause);
    }
  };
}

export const bytes = /* @__PURE__ */ consumer(consumers.bytes);
export const text = /* @__PURE__ */ consumer(consumers.text);
export const array = /* @__PURE__ */ consumer(consumers.array);
export const arrayBuffer = /* @__PURE__ */ consumer(consumers.arrayBuffer);
export const bytesSync = /* @__PURE__ */ consumerSync(consumers.bytesSync);
export const textSync = /* @__PURE__ */ consumerSync(consumers.textSync);
export const arraySync = /* @__PURE__ */ consumerSync(consumers.arraySync);
export const arrayBufferSync = /* @__PURE__ */ consumerSync(consumers.arrayBufferSync);

export async function dump(source: Input, { limit, signal }: ConsumeOptions = {}) {
  let total = 0;
  signal?.throwIfAborted();
  for await (const batch of from(source)) {
    signal?.throwIfAborted();
    if (limit !== undefined)
      for (const chunk of batch) total = range('totalBytes', total + chunk.length, 0, limit);
  }
}

export function dumpSync(source: SyncInput, { limit }: ConsumeSyncOptions = {}) {
  let total = 0;
  for (const batch of fromSync(source)) {
    if (limit !== undefined)
      for (const chunk of batch) total = range('totalBytes', total + chunk.length, 0, limit);
  }
}

export function merge(...args: (Input | MergeOptions)[]) {
  const last = args.at(-1);
  const options =
    last &&
    typeof last === 'object' &&
    !(
      Symbol.iterator in last ||
      Symbol.asyncIterator in last ||
      toStreamable in last ||
      toAsyncStreamable in last ||
      last instanceof ArrayBuffer ||
      ArrayBuffer.isView(last)
    )
      ? (args.pop() as MergeOptions)
      : {};
  return mark(consumers.merge(...(args as Input[]).map(from), options));
}

export const Stream = {
  push,
  duplex,
  broadcast,
  pull,
  pullSync,
  pipeTo,
  pipeToSync,
  from,
  fromSync,
  bytes,
  text,
  arrayBuffer,
  array,
  dump,
  bytesSync,
  textSync,
  arrayBufferSync,
  arraySync,
  dumpSync,
  merge,
  share,
  shareSync,
  tap,
  tapSync,
  ondrain,
  toStreamable,
  toAsyncStreamable,
  broadcastProtocol,
  shareProtocol,
  shareSyncProtocol,
  drainableProtocol,
};
