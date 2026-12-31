import { readFileSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { gzipSync } from 'node:zlib';

// The CLI emits linked files alongside the Worker. The legacy module
// registry omits import.meta.url but still mounts those files in /bundle.
export const workerBaseURL = '(import.meta.url ?? "file:///bundle/")';

// A relative request works for nested dependencies and Turbopack, which
// treats absolute paths in JS source as server-root URLs.
export function adapterRequest(file: string, path: string) {
  const adapter = join(import.meta.dirname, 'adapters', path);
  const id = relative(dirname(file), adapter).split(sep).join('/');
  return JSON.stringify('./' + id);
}

// Build-time reads are limited to known files from the matched installation.
// Never substitute a path from a request or follow links outside the package.
export function packageAssets(file: string, entry: string, track?: (file: string) => void) {
  const root = resolve(file, ...entry.split('/').map(() => '..'));
  function checkedPath(path: string) {
    const filename = join(root, path);
    if (
      !/^[\w@.-]+(?:\/[\w@.-]+)*$/.test(path) ||
      path.split('/').some((v) => v === '.' || v === '..') ||
      realpathSync(filename) !== join(realpathSync(root), path)
    )
      throw new Error('Invalid bundled asset: ' + path);
    return filename;
  }
  function files(path: string, pattern: RegExp) {
    const names = readdirSync(checkedPath(path), { withFileTypes: true })
      .filter((item) => item.isFile() && pattern.test(item.name))
      .map((item) => path + '/' + item.name)
      .sort();
    if (names.length > 512) throw new Error('Unexpected number of assets in ' + path);
    return names;
  }
  function read(path: string, max = 1024 * 1024) {
    const filename = checkedPath(path);
    const stat = statSync(filename);
    if (!stat.isFile() || stat.size > max)
      throw new Error('Unexpected bundled asset size or type: ' + path);
    track?.(filename);
    return readFileSync(filename);
  }
  function text(path: string) {
    return JSON.stringify(read(path).toString('utf8'));
  }
  function bytes(path: string, max?: number) {
    const data = gzipSync(read(path, max)).toString('base64');
    // Copy out of any pooled backing store for libraries accepting ArrayBuffer.
    return (
      'Uint8Array.from(require("node:zlib").gunzipSync(Buffer.from("' +
      data +
      '","base64"))).buffer'
    );
  }
  return { read, text, bytes, files };
}
