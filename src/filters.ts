import type { Options } from './core.js';
import { defaultRegistry, type getRegistry, getSourceRules } from './registry.js';
import { runtimeSources } from './rules.js';
import { activeSourceFilter } from './source-rules.js';

const defaultNames = new Set(defaultRegistry.rules.map((rule) => rule.name));

// Match import specifiers, including those only installed under a dependency.
// A root-level package lookup cannot tell us what another importer can see.
export function requestNames(
  options: Options,
  registry: ReturnType<typeof getRegistry>,
  sourceRules: ReturnType<typeof getSourceRules> = getSourceRules(registry),
) {
  const names = new Set(
    registry === defaultRegistry ? defaultNames : registry.rules.map((rule) => rule.name),
  );
  for (const [source, rule] of runtimeSources) {
    if (registry.builtins?.includes(rule.name)) names.add(source);
  }
  for (const rule of sourceRules) names.add(rule.name);
  for (const source of Object.keys(registry.unsupported)) names.add(source);
  for (const source of Object.keys(options.overrides ?? {})) names.add(source);
  for (const source of options.exclude ?? []) names.delete(source);
  return names;
}

export function transformFilter(options: Options, registry: ReturnType<typeof getRegistry>) {
  return activeSourceFilter(
    getSourceRules(registry).filter(
      ({ name }) =>
        !options.exclude?.includes(name) && !Object.hasOwn(options.overrides ?? {}, name),
    ),
  );
}

export function requestFilter(names: Set<string>, framework: string, native?: boolean) {
  // The generated facades import host modules directly. Keep their bindings
  // external even if the public name is excluded or only the bare form is active.
  // test/filters.test.mjs bundles each facade in isolation to check this list.
  const ids = new Set(names);
  for (const [source, rule] of runtimeSources) {
    if (!names.has(source) || !(native ?? !rule.portable)) continue;
    ids.add(rule.host);
    if (rule.host === 'node:fs' || rule.host === 'node:fs/promises') {
      ids.add('node:events');
      ids.add('node:buffer');
      ids.add('node:url');
      ids.add('node:fs/promises');
      if (rule.host === 'node:fs') ids.add('node:path');
    }
    if (rule.host === 'node:util') ids.add('node:assert');
    if (rule.host === 'node:module') {
      ids.add('node:path');
      ids.add('node:url');
    }
    if (rule.host === 'node:zlib') {
      ids.add('node:buffer');
      ids.add('node:stream');
    }
  }
  // The only regexp metacharacter in validated package names and overrides
  // is a dot. Use syntax shared by JS, esbuild (Go) and Rolldown (Rust).
  const alternatives = [...ids].map((name) => name.replaceAll('.', '\\.'));
  // node-resolve asks Rollup about the selected absolute path a second time.
  if (names.size && framework === 'rollup') alternatives.push(String.raw`([a-zA-Z]:)?[\\/].*`);
  return new RegExp('^(' + alternatives.join('|') + ')$');
}
