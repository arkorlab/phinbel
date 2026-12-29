import { hash } from 'node:crypto';
import { globSync, readFileSync } from 'node:fs';
import { findPackageJSON } from 'node:module';
import { basename, dirname, isAbsolute, join, normalize, posix, relative, sep } from 'node:path';

import type { Plugin } from 'rolldown';
import type { OptimizedDepInfo } from 'vite';

import { createResolver, type Options } from './core.js';

export function hasLocalOverride({ mode, overrides, exclude }: Options) {
  if (mode === 'audit' || !overrides) return false;
  return Object.entries(overrides).some(
    ([source, target]) =>
      !exclude?.includes(source) && (isAbsolute(target) || /^\.{1,2}(?:[\\/]|$)/u.test(target)),
  );
}

// With noDiscovery, Vite publishes the optimizer metadata only after bundling.
// Match the input names Vite 8 generates for explicit package specifiers.
const inputPrefixLength = 161;

function explicitInputName(id: string) {
  const name = id
    .replaceAll(/_+/g, '$&__')
    .replaceAll('/', '_')
    .replaceAll('.', '__')
    .replace(/\s*>\s*/g, '_n_');
  return name.length > 170
    ? name.slice(0, inputPrefixLength) + '_' + hash('sha256', name).slice(0, 8)
    : name;
}

interface ExplicitInputs {
  include: string[];
  root: string;
}

interface Candidate {
  id: string;
  selected?: string;
}

// For "consumer > driver", the input already points at the nested copy.
function importSource(id: string) {
  return id.split(/\s*>\s*/).at(-1)!;
}

// When discovery is disabled we need the other names a glob can include,
// even if they have no Phinbel rule. A flattened name alone cannot tell
// "driver/api_/index.js" from "driver/api/_index.js".
function* packageSubpaths(name: string, root: string) {
  let manifest;
  let exports: unknown;
  try {
    manifest = findPackageJSON(name, join(root, 'package.json'));
    if (!manifest) return;
    exports = JSON.parse(readFileSync(manifest, 'utf8').replace(/^\uFEFF/, '')).exports;
  } catch {
    // Vite skips globs for packages without a readable manifest.
    return;
  }
  const cwd = dirname(manifest);
  let files: string[] | undefined;
  function packageFiles() {
    return (files ??= globSync('**/*', {
      cwd,
      exclude: ['**/node_modules/**'],
      withFileTypes: true,
    })
      .filter((entry) => !entry.isDirectory())
      .map((entry) => relative(cwd, join(entry.parentPath, entry.name)).split(sep).join('/')));
  }
  if (!exports) {
    yield* packageFiles();
    return;
  }
  if (typeof exports !== 'object' || Array.isArray(exports)) return;
  for (let [key, target] of Object.entries(exports)) {
    if (!key.startsWith('./') || target == null) continue;
    if (!key.includes('*')) {
      yield key.slice(2);
      continue;
    }
    // Vite lists wildcard names using the first target. The actual file
    // and export conditions still come from the host's optimizer input.
    while (target && typeof target === 'object') target = Object.values(target)[0];
    if (typeof target !== 'string' || !target.startsWith('./') || !target.includes('*')) continue;
    const parts = target.slice(2).split('*');
    const fixedLength = parts.join('').length;
    for (const file of packageFiles()) {
      // Each occurrence of * in an export target stands for the same text.
      const length = (file.length - fixedLength) / (parts.length - 1);
      if (!Number.isInteger(length) || length <= 0) continue;
      const value = file.slice(parts[0].length, parts[0].length + length);
      if (parts.join(value) === file) yield key.slice(2).replace('*', () => value);
    }
  }
}

function optimizerInputs(
  input: Record<string, string>,
  overrides: string[],
  has: (source: string) => boolean,
  dependencies: () => OptimizedDepInfo[],
  explicit?: ExplicitInputs,
) {
  const inputs = new Map<string, Candidate | null>();
  function add(name: string, candidate: Candidate) {
    const current = inputs.get(name);
    // Vite emits only one chunk per flattened name. Never let an override
    // for one import change another, including an explicitly excluded one.
    if (current === undefined) inputs.set(name, candidate);
    else if (current?.id !== candidate.id) inputs.set(name, null);
  }
  if (!explicit) {
    for (const { id, file, src } of dependencies()) {
      if (src) add(basename(file, '.js'), { id, selected: src });
    }
    return inputs;
  }

  // Collect all literal inputs first. Vite includes the root for each glob.
  const globs = new Map<string, string[]>();
  for (const pattern of explicit.include) {
    if (!/[*?{[(]/.test(pattern)) {
      const id = pattern.replace(/\s*>\s*/g, ' > ');
      add(explicitInputName(id), { id });
      continue;
    }
    const root = pattern.split('/', pattern.startsWith('@') ? 2 : 1).join('/');
    add(explicitInputName(root), { id: root });
    const patterns = globs.get(root) ?? [];
    patterns.push(pattern);
    globs.set(root, patterns);
  }
  if (!globs.size) return inputs;

  // A glob can overlap a subpath override or a literal such as
  // "consumer > driver" (which shares its name with "consumer/n/driver").
  // All inputs count for collisions, but only applicable rules and
  // overrides justify walking the package's files.
  const active = new Set(overrides);
  for (const [name, candidate] of inputs) {
    if (candidate && has(importSource(candidate.id))) active.add(name);
  }
  const names = [...active].filter((name) => Object.hasOwn(input, name));
  for (const [root, patterns] of globs) {
    const prefix = explicitInputName(root + '/').slice(0, inputPrefixLength);
    if (!names.some((name) => name.startsWith(prefix))) continue;
    for (const path of packageSubpaths(root, explicit.root)) {
      const id = root + '/' + path;
      if (patterns.some((pattern) => posix.matchesGlob(id, pattern)))
        add(explicitInputName(id), { id });
    }
  }
  return inputs;
}

// Vite pre-bundles dependencies before the server can transform them. Preserve
// the specifier alongside its selected file until Rolldown resolves the entry.
// Two imports can select the same file but require different decisions.
export function optimizerEntries(
  options: Options,
  dependencies: () => OptimizedDepInfo[],
  explicit?: ExplicitInputs,
): Plugin {
  const resolver = createResolver(options);
  const overrides = Object.keys(options.overrides ?? {})
    .filter(resolver.has)
    .map(explicitInputName);
  const key = hash('sha256', JSON.stringify(options)).slice(0, 16);
  const entries = new Map<string, { source: string; file: string }>();
  return {
    name: 'phinbel:entries:' + key,
    options(config) {
      // Vite uses an array for scanning and named inputs for pre-bundling.
      if (!config.input || typeof config.input !== 'object' || Array.isArray(config.input)) return;
      const input = { ...config.input };
      entries.clear();
      const inputs = optimizerInputs(input, overrides, resolver.has, dependencies, explicit);
      for (const [name, candidate] of inputs) {
        if (!candidate) continue;
        const { id, selected } = candidate;
        const source = importSource(id);
        const file = input[name];
        if (!resolver.has(source) || typeof file !== 'string' || !isAbsolute(file)) continue;
        if (selected && normalize(selected) !== normalize(file)) continue;
        const entry = '\0phinbel:' + id;
        entries.set(entry, { source, file });
        input[name] = entry;
      }
      return { ...config, input };
    },
    async resolveId(id, importer, { isEntry }) {
      if (!isEntry || importer) return;
      const entry = entries.get(id);
      if (!entry) return;
      const { source, file } = entry;
      const original = await this.resolve(file, undefined, { isEntry: true, skipSelf: true });
      if (!original || original.external || original.id !== file) return original;
      return resolver.resolve(source, file, file, 'import') ?? original;
    },
  };
}
