import { statSync } from 'node:fs';
import { isBuiltin } from 'node:module';
import { isAbsolute, resolve } from 'node:path';

import { build } from 'esbuild';

import type { Options } from './core.js';

// Only pass a bare registry name to a package manager. Reject flags, version
// selectors, URL/Git specs and traversal segments before trimming any subpath.
function registryName(source: string) {
  if (isBuiltin(source) || source.endsWith('.git')) return;
  // A subpath such as process/browser or buffer/ explicitly selects an npm
  // shim even though the corresponding bare name is a Node built-in.
  const match = /^((?:@[a-zA-Z0-9][\w.-]*\/)?[a-zA-Z0-9][\w.-]*)(?:\/[\w-][\w.-]*)*\/?$/u.exec(
    source,
  );
  const name = match?.[1];
  if (!name || name.length > 214) return;
  if (['node_modules', 'favicon.ico'].includes(name.toLowerCase())) return;
  return name;
}

const extensions = ['.js', '.mjs', '.cjs', '.ts', '.mts', '.cts', '.jsx', '.tsx'];

function localAdapter(root: string, source: string) {
  const file = resolve(root, source);
  const stat = statSync(file, { throwIfNoEntry: false });
  if (stat?.isDirectory()) return file;
  if (stat?.isFile() && extensions.some((extension) => file.endsWith(extension))) return file;
  if (
    !stat &&
    extensions.some((extension) => statSync(file + extension, { throwIfNoEntry: false })?.isFile())
  ) {
    return file;
  }
}

/** Find direct dependencies introduced by explicit replacements. The built-in
 * rules select files from the original package and require no extra installs. */
export async function replacementPackages(options: Options, root: string): Promise<string[]> {
  const excluded = new Set(options.exclude);
  const active = new Map(
    Object.entries(options.overrides ?? {}).filter(([source]) => !excluded.has(source)),
  );
  const packages = new Set<string>();
  const adapters = new Set<string>();
  function collect(source: string) {
    const name = registryName(source);
    if (name) packages.add(name);
  }

  for (const target of active.values()) {
    if (isAbsolute(target) || /^\.{1,2}[\\/]/u.test(target)) {
      const file = localAdapter(root, target);
      if (file) adapters.add(file);
    } else {
      collect(target);
    }
  }

  if (adapters.size) {
    // Let esbuild follow local imports and tsconfig paths, discarding type-only
    // imports. Registry packages stay external even before installation.
    const { metafile } = await build({
      absWorkingDir: root,
      entryPoints: Array.from(adapters, (file, index) => ({ in: file, out: String(index) })),
      outdir: '.phinbel-scan',
      write: false,
      bundle: true,
      metafile: true,
      packages: 'external',
      platform: 'browser',
      conditions: ['workerd', 'worker', 'module'],
      resolveExtensions: extensions,
      format: 'esm',
      logLevel: 'silent',
    });
    for (const input of Object.values(metafile.inputs)) {
      for (const edge of input.imports) {
        if (edge.external && !active.has(edge.path)) collect(edge.path);
      }
    }
  }
  return [...packages].sort();
}
