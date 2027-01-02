import { statSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';

import { xxh3, xxh3Create, xxh3Update, xxh3Digest } from 'pure-xxhash';

// Parcel's asset IDs are zero-padded XXH3-64 values. The streaming class
// hashes the concatenated bytes, including across string/buffer boundaries.
const hex = (n: bigint) => n.toString(16).padStart(16, '0');
export const hashString = (s: string) => hex(xxh3(s));
export const hashBuffer = (buf: Uint8Array) => hex(xxh3(buf));
export class Hash {
  private state = xxh3Create();
  writeString(s: string) {
    this.state = xxh3Update(this.state, s);
  }
  writeBuffer(buf: Uint8Array) {
    this.state = xxh3Update(this.state, buf);
  }
  finish() {
    return hex(xxh3Digest(this.state));
  }
}

function stat(path: string) {
  try {
    return statSync(path, { throwIfNoEntry: false });
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOTDIR') throw e;
  }
}
export function findFirstFile(files: string[]) {
  return files.find((file) => stat(file)?.isFile()) ?? null;
}
export function findAncestorFile(names: string[], from: string, root: string) {
  const end = resolve(root);
  for (let dir = resolve(from); ; dir = dirname(dir)) {
    if (basename(dir) === 'node_modules') return null;
    const found = findFirstFile(names.map((name) => join(dir, name)));
    if (found || dir === end || dir === dirname(dir)) return found;
  }
}
export function findNodeModule(name: string, from: string) {
  for (let dir = resolve(from); dir !== dirname(dir); dir = dirname(dir)) {
    if (basename(dir) === 'node_modules') continue;
    const path = join(dir, 'node_modules', name);
    if (stat(path)?.isDirectory()) return path;
  }
  return null;
}
