import { createHash } from 'node:crypto';
import { closeSync, lstatSync, openSync, readSync, readdirSync, readlinkSync } from 'node:fs';
import { join } from 'node:path';

export type Snapshot = Map<string, string>;
export type Change = { type: 'create' | 'delete' | 'update'; path: string };
type Ignore = (file: string) => boolean;

// Workerd may report zero mtime and inode for every file, even after a
// same-size rewrite. Retain only a digest per file. Do not follow symlinks.
function fingerprint(file: string) {
  const fd = openSync(file, 'r');
  try {
    const hash = createHash('sha256');
    const chunk = Buffer.allocUnsafe(65536);
    for (;;) {
      const n = readSync(fd, chunk, 0, chunk.length, null);
      if (!n) return hash.digest('hex');
      hash.update(chunk.subarray(0, n));
    }
  } finally {
    closeSync(fd);
  }
}

export function snapshot(root: string, recursive = false, ignore?: Ignore) {
  const files: Snapshot = new Map();
  function visit(file: string) {
    if (file !== root && ignore?.(file)) return;
    const stat = lstatSync(file, { throwIfNoEntry: false });
    if (!stat) return;
    if (stat.isDirectory()) {
      files.set(file, 'dir');
      if (file === root || recursive) for (const name of readdirSync(file)) visit(join(file, name));
    } else if (stat.isSymbolicLink()) {
      files.set(file, 'link:' + readlinkSync(file));
    } else if (stat.isFile()) {
      files.set(file, [stat.size, stat.mode, stat.mtimeMs, fingerprint(file)].join(':'));
    }
  }
  visit(root);
  return files;
}

export function compare(before: Snapshot, after: Snapshot) {
  const events: Change[] = [];
  for (const file of before.keys())
    if (!after.has(file)) events.push({ type: 'delete', path: file });
  for (const [path, id] of after) {
    if (before.get(path) !== id)
      events.push({ type: before.has(path) ? 'update' : 'create', path });
  }
  return events;
}

// A running poll belongs to the request that created its timer. Stop
// explicitly on close, unsubscribe, abort or an error while reading.
export function poll(
  scan: () => Snapshot,
  interval: number,
  onChange: (changes: Change[]) => void,
  onError: (error: unknown) => void,
) {
  let current = scan();
  const timer = setInterval(() => {
    let next: Snapshot;
    try {
      next = scan();
    } catch (err) {
      clearInterval(timer);
      onError(err);
      return;
    }
    const changes = compare(current, next);
    current = next;
    if (changes.length) onChange(changes);
  }, interval);
  return timer;
}
