import { readFileSync } from 'node:fs';
import { basename, dirname, join, relative, sep } from 'node:path';

import type { BuildOptions, OnResolveArgs } from 'esbuild';

// Probe the browser resolver without re-entering either Phinbel or the
// CLI's native/optional built-in bridge.
export const browserProbe = Symbol('phinbel-browser-resolution');

const extensions = ['.tsx', '.ts', '.jsx', '.js', '.css', '.json'];

// build.resolve() omits esbuild's disabled flag when the package exists.
// Inspect the browser map in the relevant package scope. Enabled modules
// can also have sideEffects set to false.
function mappedToEmpty(
  dir: string,
  request: string,
  resolvedFile: boolean,
  suffixes: string[],
  inputs: Set<string>,
) {
  while (dir && basename(dir) !== 'node_modules' && dirname(dir) !== dir) {
    const manifest = join(dir, 'package.json');
    inputs.add(manifest);
    let pkg;
    try {
      pkg = JSON.parse(readFileSync(manifest, 'utf8').replace(/^\uFEFF/, ''));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return false;
      dir = dirname(dir);
      continue;
    }
    // A package's exports map bypasses browser remapping of its entry file.
    if (resolvedFile && pkg?.exports != null) return false;
    const map = pkg?.browser;
    if (!map || typeof map !== 'object') return false;
    const key = resolvedFile ? relative(dir, request).split(sep).join('/') : request;
    // esbuild tries bare package names with extensions before falling back
    // to an exact relative path. './foo.js' and 'foo.js' are distinct here.
    for (const candidate of [key, key + '/index']) {
      for (const extension of ['', ...suffixes]) {
        const name = candidate + extension;
        if (Object.hasOwn(map, name)) return map[name] === false;
        if (resolvedFile && Object.hasOwn(map, './' + name)) return map['./' + name] === false;
      }
    }
    return map['./' + key] === false;
  }
  return false;
}

export function browserDisabled(
  options: BuildOptions,
  args: OnResolveArgs,
  file: string,
  inputs: Set<string>,
) {
  if ((options.platform ?? 'browser') !== 'browser') return false;
  const suffixes = options.resolveExtensions ?? extensions;
  // esbuild applies aliases before browser maps and resolves the substituted
  // request from the working directory instead of the importer's directory.
  const alias = Object.keys(options.alias ?? {})
    .filter((key) => args.path === key || args.path.startsWith(key + '/'))
    .sort((a, b) => b.length - a.length)[0];
  const request = alias ? options.alias![alias] + args.path.slice(alias.length) : args.path;
  const dir = alias ? (options.absWorkingDir ?? process.cwd()) : args.resolveDir;
  return (
    mappedToEmpty(dir, request, false, suffixes, inputs) ||
    mappedToEmpty(dirname(file), file, true, suffixes, inputs)
  );
}
