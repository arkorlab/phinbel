import { hash } from 'node:crypto';
import { basename, isAbsolute, normalize } from 'node:path';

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
function explicitInputName(id: string) {
  const name = id
    .replaceAll(/_+/g, '$&__')
    .replaceAll('/', '_')
    .replaceAll('.', '__')
    .replace(/\s*>\s*/g, '_n_');
  return name.length > 170 ? name.slice(0, 161) + '_' + hash('sha256', name).slice(0, 8) : name;
}

// Vite expands a glob to its package root and matching subpaths. Built-in
// rules target roots. Only explicit overrides can also target a subpath.
// Let the actual optimizer inputs decide which candidates were included.
function explicitCandidates(include: string[], overrides: Options['overrides']) {
  const ids = new Set(include);
  for (const pattern of include) {
    if (!/[*?{[(]/.test(pattern)) continue;
    const root = pattern.split('/', pattern.startsWith('@') ? 2 : 1).join('/');
    ids.add(root);
    for (const source of Object.keys(overrides ?? {})) {
      if (source.startsWith(root + '/')) ids.add(source);
    }
  }
  return ids;
}

// Vite pre-bundles dependencies before the server can transform them. Preserve
// the specifier alongside its selected file until Rolldown resolves the entry.
// Two imports can select the same file but require different decisions.
export function optimizerEntries(
  options: Options,
  dependencies: () => OptimizedDepInfo[],
  explicit?: string[],
): Plugin {
  const resolver = createResolver(options);
  const key = hash('sha256', JSON.stringify(options)).slice(0, 16);
  const entries = new Map<string, { source: string; file: string }>();
  return {
    name: 'phinbel:entries:' + key,
    options(config) {
      // Vite uses an array for scanning and named inputs for pre-bundling.
      if (!config.input || typeof config.input !== 'object' || Array.isArray(config.input)) return;
      const input = { ...config.input };
      entries.clear();
      function register(id: string, name: string, selected?: string) {
        // For "consumer > driver", the input already points at the nested copy.
        const source = id.split(/\s*>\s*/).at(-1)!;
        const file = input[name];
        if (!resolver.has(source) || typeof file !== 'string' || !isAbsolute(file)) return;
        if (selected && normalize(selected) !== normalize(file)) return;
        const entry = '\0phinbel:' + id;
        entries.set(entry, { source, file });
        input[name] = entry;
      }
      if (explicit) {
        for (const id of explicitCandidates(explicit, options.overrides)) {
          register(id, explicitInputName(id));
        }
      } else {
        for (const { id, file, src } of dependencies()) {
          if (src) register(id, basename(file, '.js'), src);
        }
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
