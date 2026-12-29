import { hash } from 'node:crypto';
import { basename, isAbsolute, join, normalize, posix } from 'node:path';

import type { Plugin } from 'rolldown';
import type { OptimizedDepInfo } from 'vite';

import { createResolver, type Options } from './core.js';

export const optimizerProbe = Symbol('phinbel:optimizer');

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

interface ExplicitInputs {
  include: string[];
  root: string;
}

interface Candidate {
  id: string;
  selected?: string;
  probe?: string;
}

function optimizerInputs(
  options: Options,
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
    else if (current.probe && !candidate.probe) inputs.set(name, candidate);
  }
  if (!explicit) {
    for (const { id, file, src } of dependencies()) {
      if (src) add(basename(file, '.js'), { id, selected: src });
    }
    return inputs;
  }

  // Vite also includes the package root for a glob. Only overrides can
  // target subpaths. A glob match is a candidate until the host verifies it.
  const subpaths = new Set([...Object.keys(options.overrides ?? {}), ...(options.exclude ?? [])]);
  const probe = join(explicit.root, 'package.json');
  for (const pattern of explicit.include) {
    if (!/[*?{[(]/.test(pattern)) {
      const id = pattern.replace(/\s*>\s*/g, ' > ');
      add(explicitInputName(id), { id });
      continue;
    }
    const root = pattern.split('/', pattern.startsWith('@') ? 2 : 1).join('/');
    add(explicitInputName(root), { id: root });
    for (const id of subpaths) {
      if (id.startsWith(root + '/') && posix.matchesGlob(id, pattern))
        add(explicitInputName(id), { id, probe });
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
  const key = hash('sha256', JSON.stringify(options)).slice(0, 16);
  const entries = new Map<string, { source: string; file: string; probe?: string }>();
  return {
    name: 'phinbel:entries:' + key,
    options(config) {
      // Vite uses an array for scanning and named inputs for pre-bundling.
      if (!config.input || typeof config.input !== 'object' || Array.isArray(config.input)) return;
      const input = { ...config.input };
      entries.clear();
      for (const [name, candidate] of optimizerInputs(options, dependencies, explicit)) {
        if (!candidate) continue;
        const { id, selected, probe } = candidate;
        // For "consumer > driver", the input already points at the nested copy.
        const source = id.split(/\s*>\s*/).at(-1)!;
        const file = input[name];
        if (!resolver.has(source) || typeof file !== 'string' || !isAbsolute(file)) continue;
        if (selected && normalize(selected) !== normalize(file)) continue;
        const entry = '\0phinbel:' + id;
        entries.set(entry, { source, file, probe });
        input[name] = entry;
      }
      return { ...config, input };
    },
    async resolveId(id, importer, { isEntry }) {
      if (!isEntry || importer) return;
      const entry = entries.get(id);
      if (!entry) return;
      const { source, file, probe } = entry;
      const original = await this.resolve(file, undefined, { isEntry: true, skipSelf: true });
      if (!original || original.external || original.id !== file) return original;
      if (probe) {
        // Different imports can flatten to the same name. Resolve a glob
        // candidate from the project, bypassing Vite's flattened entry map
        // and our own overrides. An unexported subpath can reject resolution.
        const match = await this.resolve(source, probe, {
          custom: { [optimizerProbe]: true },
        }).catch(() => null);
        if (!match || match.external || normalize(match.id) !== normalize(file)) return original;
      }
      return resolver.resolve(source, file, file, 'import') ?? original;
    },
  };
}
