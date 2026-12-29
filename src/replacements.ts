import { existsSync } from 'node:fs';
import { isBuiltin } from 'node:module';
import { extname, isAbsolute, resolve } from 'node:path';

import { build } from 'esbuild';

import { resolveWorker, type Options } from './core.js';

// Only pass a bare registry name to a package manager. Reject flags, version
// selectors, URL/Git specs and traversal segments before trimming any subpath.
function registryName(source: string, declared: ReadonlySet<string>) {
  // A bare 'events' can select an installed shim. Explicit node: requests
  // always stay with the runtime. Never guess npm shims for other built-ins.
  if (source.startsWith('node:') || source.endsWith('.git')) return;
  // A subpath such as process/browser or buffer/ explicitly selects an npm
  // shim even though the corresponding bare name is a Node built-in.
  const match = /^((?:@[a-zA-Z0-9][\w.-]*\/)?[a-zA-Z0-9][\w.-]*)(?:\/[\w-][\w.-]*)*\/?$/u.exec(
    source,
  );
  const name = match?.[1];
  if (!name || name.length > 214) return;
  if (isBuiltin(source) && !declared.has(name)) return;
  if (['node_modules', 'favicon.ico'].includes(name.toLowerCase())) return;
  return name;
}

const extensions = ['.js', '.mjs', '.cjs', '.ts', '.mts', '.cts', '.jsx', '.tsx'];

function localAdapter(root: string, source: string, kind: 'import' | 'require') {
  try {
    const file = resolveWorker(root, source, kind);
    if (file && extensions.includes(extname(file))) return file;
  } catch (error) {
    // An adapter may not have been created yet. Keep errors for existing files.
    if (existsSync(resolve(root, source))) throw error;
  }
}

/** Find direct dependencies introduced by explicit replacements. The built-in
 * rules select files from the original package and require no extra installs. */
export async function replacementPackages(
  options: Options,
  root: string,
  declared: ReadonlySet<string> = new Set(),
): Promise<string[]> {
  const excluded = new Set(options.exclude);
  const active = new Map(
    Object.entries(options.overrides ?? {}).filter(([source]) => !excluded.has(source)),
  );
  const packages = new Set<string>();
  const adapters = new Set<string>();
  function collect(source: string) {
    const name = registryName(source, declared);
    if (name) packages.add(name);
  }

  for (const target of active.values()) {
    if (isAbsolute(target) || /^\.{1,2}[\\/]/u.test(target)) {
      // Directory overrides may expose separate module and main entries.
      for (const kind of ['import', 'require'] as const) {
        const file = localAdapter(root, target, kind);
        if (file) adapters.add(file);
      }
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
