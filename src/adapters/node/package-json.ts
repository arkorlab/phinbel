import path from 'node:path';
import url from 'node:url';

import { invalid } from '../validation.js';
import { invalidValue } from './common.js';

function file(value: string | URL) {
  return typeof value === 'string' && path.isAbsolute(value)
    ? url.pathToFileURL(value)
    : new URL(value);
}

function* parents(start: string) {
  let dir = start;
  while (true) {
    yield dir;
    const parent = path.dirname(dir);
    if (parent === dir) return;
    dir = parent;
  }
}

export function lookupPaths(base: string | URL, specifier?: string) {
  const absolute = url.fileURLToPath(file(base));
  const dir = absolute.endsWith('/') ? absolute : path.dirname(absolute);
  if (specifier && /^\.{1,2}(?:\/|$)/.test(specifier)) return [path.resolve(dir)];
  return [...parents(dir)]
    .filter((root) => path.basename(root) !== 'node_modules')
    .map((root) => path.join(root, 'node_modules'));
}

// Workerd can read files in its VFS, but a bundled npm dependency need not
// have a corresponding directory. Never consult the build machine's files.
export function lookupPackageJSON(specifier: string | URL, base?: string | URL) {
  if (typeof specifier !== 'string' && !(specifier instanceof URL))
    throw invalid('specifier must be a string or URL');
  const fs = globalThis.process?.getBuiltinModule?.('node:fs');
  if (!fs?.statSync)
    throw Object.assign(new Error('findPackageJSON requires node:fs'), {
      code: 'ERR_METHOD_NOT_IMPLEMENTED',
    });
  const stat = (name: string) => fs.statSync(name, { throwIfNoEntry: false });
  const missing = () =>
    Object.assign(new Error('Cannot find module ' + specifier), { code: 'ERR_MODULE_NOT_FOUND' });
  const parent = base === undefined ? undefined : file(base);
  const value = String(specifier);
  const absolute = /^(?:[a-z][a-z0-9+.-]*:|\/)/i.test(value);
  if (!absolute && !parent)
    throw Object.assign(new TypeError('Relative and bare specifiers require a base URL or path'), {
      code: 'ERR_UNSUPPORTED_RESOLVE_REQUEST',
    });
  if (!absolute && !/^\.{1,2}(?:\/|$)/.test(value)) {
    const parts = value.split('/');
    const name = parts.slice(0, value.startsWith('@') ? 2 : 1);
    if (
      (value.startsWith('@') && name.length < 2) ||
      name.some((part) => !part || /^[.]|[%\\]/.test(part))
    )
      throw invalidValue('specifier');
    for (const dir of lookupPaths(parent!)) {
      const manifest = path.join(dir, ...name, 'package.json');
      if (stat(manifest)?.isFile()) return manifest;
    }
    throw missing();
  }
  const target = url.fileURLToPath(new URL(value, parent ?? 'file:///'));
  const entry = stat(target);
  if (!entry) throw missing();
  for (const dir of parents(entry.isDirectory() ? target : path.dirname(target))) {
    if (path.basename(dir) === 'node_modules') break;
    const manifest = path.join(dir, 'package.json');
    if (stat(manifest)?.isFile()) return manifest;
  }
}
