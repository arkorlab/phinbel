import { realpathSync, readFileSync, statSync } from 'node:fs';
import { isBuiltin } from 'node:module';
import { dirname, isAbsolute, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

import { lookupPaths } from '../node/package-json.js';

export function parentPath(value: string | URL) {
  if (value instanceof URL || value.startsWith('file:')) return fileURLToPath(value);
  return resolve(value);
}

function stat(path: string) {
  try {
    return statSync(path, { throwIfNoEntry: false });
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOTDIR') throw e;
  }
}
const extensions = ['.js', '.json', '.node'];
export const scriptExtensions = [
  '.js',
  '.json',
  '.ts',
  '.tsx',
  '.jsx',
  '.mjs',
  '.mts',
  '.cjs',
  '.cts',
];

function file(path: string, exts: string[]) {
  if (stat(path)?.isFile()) return realpathSync(path);
  for (const ext of exts) {
    const name = path + ext;
    if (stat(name)?.isFile()) return realpathSync(name);
  }
}

function find(path: string, exts: string[]) {
  const exact = file(path, exts);
  if (exact) return exact;
  if (!stat(path)?.isDirectory()) return;
  const manifest = join(path, 'package.json');
  if (stat(manifest)?.isFile()) {
    const { main } = JSON.parse(readFileSync(manifest, 'utf8'));
    if (typeof main === 'string' && main) {
      const base = resolve(path, main);
      const entry = file(base, exts) ?? file(join(base, 'index'), exts);
      if (entry) return entry;
    }
  }
  return file(join(path, 'index'), exts);
}

function missing(id: string, from: string): never {
  throw Object.assign(new Error("Cannot find module '" + id + "' from " + from), {
    code: 'MODULE_NOT_FOUND',
  });
}

// Only look in workerd's filesystem. In particular, the build host's
// node_modules tree must never be exposed as a runtime require() service.
export function resolveFile(id: string, from: string | URL, exts = extensions, dirs?: string[]) {
  if (typeof id !== 'string' || !id) throw new TypeError('Expected a module specifier');
  const base = parentPath(from);
  if (isBuiltin(id)) return id;
  if (id.startsWith('file:')) id = fileURLToPath(id);
  if (isAbsolute(id) || /^\.{1,2}(?:\/|$)/.test(id))
    return find(resolve(dirname(base), id), exts) ?? missing(id, base);
  const parts = id.split('/');
  const name = parts.splice(0, id.startsWith('@') ? 2 : 1);
  if (id.includes(':') || name.some((x) => !x || x.startsWith('.')) || parts.includes('..'))
    return missing(id, base);
  for (const dir of dirs ?? lookupPaths(base)) {
    const root = join(dir, ...name);
    const manifest = join(root, 'package.json');
    if (stat(manifest)?.isFile()) {
      const map = JSON.parse(readFileSync(manifest, 'utf8')).exports;
      if (map !== undefined) {
        const subpath = parts.length ? './' + parts.join('/') : '.';
        let target =
          map && typeof map === 'object' && Object.keys(map).some((k) => k.startsWith('.'))
            ? map[subpath]
            : subpath === '.'
              ? map
              : undefined;
        while (target && typeof target === 'object' && !Array.isArray(target)) {
          const key = Object.keys(target).find((k) => ['node', 'require', 'default'].includes(k));
          target = key ? target[key] : undefined;
        }
        if (
          typeof target !== 'string' ||
          !target.startsWith('./') ||
          !resolve(root, target).startsWith(root + sep)
        )
          throw Object.assign(
            new Error('Package subpath ' + subpath + ' is not exported by ' + root),
            { code: 'ERR_PACKAGE_PATH_NOT_EXPORTED' },
          );
        return file(resolve(root, target), []) ?? missing(id, base);
      }
    }
    const found = find(join(root, ...parts), exts);
    if (found) return found;
  }
  return missing(id, base);
}
