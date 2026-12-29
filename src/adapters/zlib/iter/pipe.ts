import { pull, pullSync, type Transform, type SyncTransform } from 'new-streams';

import { invalid } from '../validation.js';
import { from, fromSync } from './source.js';

interface Options {
  preventClose?: boolean;
  preventFail?: boolean;
  signal?: AbortSignal;
  failOnIncompleteClose?: boolean;
}
interface SyncWriter {
  writeSync(data: Uint8Array): boolean;
  writevSync?(data: Uint8Array[]): boolean;
  endSync?(): number;
  fail?(reason: unknown): unknown;
}
interface Writer extends Partial<SyncWriter> {
  write(data: Uint8Array, options: Options): unknown;
  writev?(data: Uint8Array[], options: Options): unknown;
  end?(options: Options): unknown;
}

function parse<T, W>(args: (T | W | Options)[], method: string) {
  const last = args.at(-1);
  const options =
    last && typeof last === 'object' && !(method in last) ? (args.pop() as Options) : {};
  const writer = args.pop() as W;
  if (!writer || typeof writer !== 'object' || !(method in writer))
    throw invalid('Expected a stream writer');
  return { writer, options, transforms: args as T[] };
}

function blocked(closing = false) {
  return closing
    ? Object.assign(new Error('Writer cannot close synchronously'), { code: 'ERR_INVALID_STATE' })
    : Object.assign(new RangeError('Write exceeds byte budget'), { code: 'ERR_OUT_OF_RANGE' });
}

// The prototype API calls writer.write in both modes. Node's synchronous
// pipeline instead requires the nonblocking methods and never falls back.
export function pipeToSync(
  source: Parameters<typeof fromSync>[0],
  ...args: (SyncTransform | SyncWriter | Options)[]
) {
  const { writer, options, transforms } = parse<SyncTransform, SyncWriter>(args, 'writeSync');
  let total = 0;
  let incomplete = false;
  try {
    for (const batch of pullSync(fromSync(source), ...transforms)) {
      if (batch.length > 1 && writer.writevSync) {
        if (!writer.writevSync(batch)) throw blocked();
        for (const chunk of batch) total += chunk.byteLength;
      } else
        for (const chunk of batch) {
          if (!writer.writeSync(chunk)) throw blocked();
          total += chunk.byteLength;
        }
    }
    if (!options.preventClose && writer.endSync?.() === -1) {
      incomplete = true;
      throw blocked(true);
    }
    return total;
  } catch (cause) {
    if (!options.preventFail && (!incomplete || options.failOnIncompleteClose))
      writer.fail?.(cause);
    throw cause;
  }
}

export async function pipeTo(
  source: Parameters<typeof from>[0],
  ...args: (Transform | Writer | Options)[]
) {
  const { writer, options, transforms } = parse<Transform, Writer>(args, 'write');
  const opts = { signal: options.signal };
  let total = 0;
  try {
    opts.signal?.throwIfAborted();
    for await (const batch of pull(from(source), ...transforms, opts)) {
      opts.signal?.throwIfAborted();
      if (batch.length > 1 && (writer.writevSync || writer.writev)) {
        if (!writer.writevSync?.(batch)) {
          if (writer.writev) await writer.writev(batch, opts);
          else for (const chunk of batch) await writer.write(chunk, opts);
        }
        for (const chunk of batch) total += chunk.byteLength;
      } else
        for (const chunk of batch) {
          if (!writer.writeSync?.(chunk)) await writer.write(chunk, opts);
          total += chunk.byteLength;
        }
    }
    opts.signal?.throwIfAborted();
    if (!options.preventClose && (writer.endSync?.() ?? -1) < 0) await writer.end?.(opts);
    return total;
  } catch (cause) {
    if (!options.preventFail) await writer.fail?.(cause);
    throw cause;
  }
}
