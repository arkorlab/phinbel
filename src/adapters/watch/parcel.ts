import { readFileSync, statSync, writeFileSync } from 'node:fs';
import { relative } from 'node:path';

import { type Change, type Snapshot, compare, poll, snapshot } from './snapshot.js';

interface Options {
  ignorePaths?: string[];
  ignoreGlobs?: string[];
}
type Callback = (error: unknown, events: Change[]) => void;
const subscriptions = new WeakMap<Callback, Map<string, ReturnType<typeof setInterval>>>();

// Keep Parcel's published createWrapper, including its normalization of
// absolute ignores, picomatch globs and regular expressions.
function scan(dir: string, options: Options, target?: string) {
  const rules = options.ignoreGlobs?.map((pattern) => new RegExp(pattern));
  const excluded = (path: string) =>
    path === target ||
    !!options.ignorePaths?.includes(path) ||
    !!rules?.some((r) => r.test(relative(dir, path)) || r.test(path));
  return () => snapshot(dir, true, excluded);
}

export async function subscribe(dir: string, callback: Callback, opts: Options) {
  if (!statSync(dir).isDirectory()) throw new Error('Expected a directory: ' + dir);
  const timers = subscriptions.get(callback) ?? new Map();
  if (timers.has(dir)) return;
  const timer = poll(
    scan(dir, opts),
    80,
    (events) => callback(null, events),
    (error) => {
      timers.delete(dir);
      callback(error, []);
    },
  );
  timers.set(dir, timer);
  subscriptions.set(callback, timers);
}

export async function unsubscribe(dir: string, callback: Callback) {
  const timers = subscriptions.get(callback);
  clearInterval(timers?.get(dir));
  timers?.delete(dir);
}

// Snapshot files are internal to this Worker implementation, on the same
// request filesystem as the watched tree. No native snapshot format or
// access to host filesystem journals is assumed.
export async function writeSnapshot(dir: string, target: string, opts: Options) {
  const files = scan(dir, opts, target)();
  writeFileSync(target, JSON.stringify({ version: 1, dir, files: [...files] }));
}

export async function getEventsSince(dir: string, target: string, opts: Options) {
  const saved = JSON.parse(readFileSync(target, 'utf8'));
  if (saved?.dir !== dir || saved.version !== 1 || !Array.isArray(saved.files))
    throw new Error('Expected a Worker snapshot for ' + dir);
  const before: Snapshot = new Map(saved.files);
  for (const [path, id] of before) {
    if (
      typeof path !== 'string' ||
      !(path === dir || path.startsWith(dir + '/')) ||
      typeof id !== 'string'
    )
      throw new TypeError('Invalid Worker snapshot entry');
  }
  return compare(before, scan(dir, opts, target)());
}
