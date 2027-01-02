import { readFileSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';

import type { UpwindPlugin } from '@stayingupwind/adapter';

import { loadOptions } from './config.js';
import { validateOptions, type Options } from './core.js';
import { isClientEntry } from './next-boundary.js';
import { defaultRegistry, getRegistry, getSourceRules } from './registry.js';
import { ruleGroups, runtimeRules } from './rules.js';
import { webpackHooks } from './webpack.js';

type NextBuildConfig = Parameters<NonNullable<UpwindPlugin['modifyConfig']>>[0];
type ActiveRegistry = ReturnType<typeof getRegistry>;
export type UpwindOptions = Pick<
  Options,
  'root' | 'mode' | 'nodeCompat' | 'exclude' | 'overrides' | 'registry'
>;

// Version checks happen on the resolved file. Register each shipped group
// once rather than repeating its entries for every supported release.
function entriesFor(registry: ActiveRegistry) {
  return registry === defaultRegistry ? ruleGroups : registry.rules;
}

// Next externalizes some packages, including bcrypt and sharp, by default.
// An external does not pass through either the loader or the webpack resolver.
function bundleCandidates(
  config: NextBuildConfig,
  options: UpwindOptions,
  registry: ActiveRegistry,
) {
  if (options.mode === 'audit') return;
  const external = new Set(config.serverExternalPackages);
  const targets = new Set(config.transpilePackages);
  for (const { name } of [...entriesFor(registry), ...getSourceRules(registry)]) {
    if (!external.has(name) && !options.exclude?.includes(name)) targets.add(name);
  }
  for (const source of Object.keys(options.overrides ?? {})) {
    if (options.exclude?.includes(source)) continue;
    const name = source
      .split('/')
      .slice(0, source.startsWith('@') ? 2 : 1)
      .join('/');
    if (external.has(name)) {
      throw new Error(`[phinbel] Remove ${name} from serverExternalPackages to override it.`);
    }
    // Upwind applies its own driver defaults after the plugins and leaves
    // packages listed in transpilePackages to Next.js.
    targets.add(name);
  }
  // Turbopack runs our JS loader on these packages without transpilation.
  // Opting them in also parses their published tsconfig, which extends a
  // missing gts file. Preserve anything the project explicitly opted into.
  if (process.env.TURBOPACK) {
    for (const name of ['bigint-buffer', '@trufflesuite/bigint-buffer']) {
      if (!config.transpilePackages?.includes(name)) targets.delete(name);
    }
  }
  config.transpilePackages = [...targets];
}

function installTurbopack(
  config: NextBuildConfig,
  options: UpwindOptions,
  registry: ActiveRegistry,
) {
  const { rules, unsupported } = registry;
  // Turbopack cannot run unplugin's resolveId. Use the file it actually
  // selected, preserving package versions and conditional exports.
  const resolveExtensions = config.turbopack?.resolveExtensions;
  const loader = fileURLToPath(new URL('./upwind-loader.cjs', import.meta.url));
  const packages = new Set([...Object.keys(unsupported), ...Object.keys(options.overrides ?? {})]);
  const merged = { ...config.turbopack?.rules };
  const prefix = '**/node_modules/';
  const entries = new Map<string, Set<string>>();
  function include(name: string, file: string) {
    const path = name + '/' + file;
    // Leave an existing exact rule in charge before combining alternatives.
    if (merged[prefix + path]) return false;
    // All default entries use the same loader. Keep package-wide globs
    // separate, and group custom registry entries by their loader options.
    const group = options.registry || packages.has(name) ? name : '';
    const files = entries.get(group);
    if (files) files.add(path);
    else entries.set(group, new Set([path]));
    return true;
  }
  for (const name of packages) {
    if (options.exclude?.includes(name)) continue;
    if (name.split('/').length !== (name.startsWith('@') ? 2 : 1)) {
      throw new Error(`[phinbel] Turbopack overrides must target a package root: ${name}`);
    }
    // The loader verifies this is the actual entry before replacing it.
    include(name, '**/*.{js,cjs,mjs,jsx,ts,cts,mts,tsx}');
  }
  for (const { name, entry, strategy, replacement, needsBuffer, needsStream } of entriesFor(
    registry,
  )) {
    if (packages.has(name) || options.exclude?.includes(name)) continue;
    include(name, entry);
    // Edge resolution can reach the bundled file directly via a browser
    // mapping. Let core check its runtime requirements on that path too.
    if (options.nodeCompat === false && strategy === 'bundled' && (needsBuffer || needsStream)) {
      include(name, replacement);
    }
  }
  let handlesFlock = false;
  for (const rule of getSourceRules(registry)) {
    if (packages.has(rule.name) || options.exclude?.includes(rule.name)) continue;
    for (const entry of rule.entries) {
      if (include(rule.name, entry) && rule.name === 'fs-ext') handlesFlock = true;
    }
  }
  for (const [name, files] of entries) {
    // Next serializes the loader options once per glob. Sending an extended
    // default registry to every file would multiply its size by the number
    // of entries. Keep every version and format of the matched package.
    const settings = options.registry
      ? { ...options, registry: { ...registry, rules: rules.filter((rule) => rule.name === name) } }
      : options;
    const loaders = [
      {
        loader,
        options: {
          phinbel: JSON.stringify(settings),
          cacheComponents: config.cacheComponents === true,
          ...(resolveExtensions && { resolveExtensions }),
        },
      },
    ];
    const paths = [...files];
    const pattern = paths.length === 1 ? paths[0] : '{' + paths.join(',') + '}';
    merged[prefix + pattern] ??= {
      condition: { all: ['production', { not: 'browser' }] },
      loaders,
    };
  }
  // Built-ins and failed lookups have no on-disk entry to load. Only
  // inspect candidate server importers, keeping aliases and externals intact.
  const skipImport = (id: string) =>
    options.exclude?.includes(id) ||
    config.serverExternalPackages?.includes(id) ||
    config.turbopack?.resolveAlias?.[id] !== undefined;
  function inspectImports(
    glob: string,
    names: string[],
    content: RegExp,
    edgeOnly: boolean,
    exclude?: string[],
  ) {
    const settings: Options = {
      mode: options.mode,
      nodeCompat: options.nodeCompat,
      exclude,
      registry: { builtins: names },
    };
    merged[glob] ??= {
      condition: {
        all: [
          'production',
          edgeOnly ? 'edge-light' : { not: 'browser' },
          { not: { path: '**/node_modules/next/**' } },
          { content },
        ],
      },
      loaders: [
        {
          loader,
          options: { phinbel: JSON.stringify(settings), builtinImports: true },
        },
      ],
    };
  }
  const runtime = runtimeRules.filter(
    (rule) =>
      registry.builtins?.includes(rule.name) && (options.nodeCompat === true || rule.portable),
  );
  const sources = runtime.flatMap((rule) => rule.sources);
  const exclude = sources.filter(skipImport);
  if (exclude.length < sources.length) {
    // Only the shipped built-in names (letters, colons and slashes) enter
    // this pattern. Exclusions and app aliases cannot add patterns.
    const enabled = sources.filter((id) => !exclude.includes(id));
    const quote = /["'`]/.source;
    const content = new RegExp(quote + '(?:' + enabled.join('|') + ')' + quote);
    // Core needs the active fs-ext rule to verify descriptor tracking for
    // fs imports. The add-on itself still goes through its entry loader.
    const names = runtime.map((rule) => rule.name);
    if (handlesFlock && !skipImport('fs-ext') && runtime.some((rule) => rule.tracked)) {
      names.push('fs-ext');
    }
    inspectImports(
      '*.{js,jsx,mjs,cjs,ts,tsx,mts,cts}',
      names,
      content,
      options.nodeCompat === undefined,
      exclude,
    );
  }
  // Two XZ releases export their main module for import only. Core checks
  // the exact installed manifest before redirecting a literal require().
  const xz = 'node-liblzma';
  if (
    registry.builtins?.includes(xz) &&
    options.mode !== 'audit' &&
    !packages.has(xz) &&
    !skipImport(xz)
  ) {
    inspectImports('**/*.{js,jsx,mjs,cjs,ts,tsx,mts,cts}', [xz], /["'`]node-liblzma["'`]/, false);
  }
  config.turbopack = { ...config.turbopack, rules: merged };
}

// The server compilation also discovers Client Components. Leave these
// modules in place so Next can generate its client references.
function nextWebpack(options: UpwindOptions) {
  const hooks = webpackHooks(
    options,
    (file) =>
      isAbsolute(file) &&
      /\.[cm]?[jt]sx?$/.test(file) &&
      isClientEntry(file, readFileSync(file, 'utf8')),
    // Client Component dependencies inherit the SSR layer even if only
    // their parent declares 'use client'.
    (layer) => layer === 'ssr',
  );
  return { apply: hooks.webpack };
}

/** Register with createAdapter({ plugins: [phinbel()] }) in the project's adapter module. */
export function phinbel(options: UpwindOptions = {}): UpwindPlugin {
  validateOptions(options);
  return {
    name: 'phinbel',
    modifyConfig(config, { phase, projectDir, target }) {
      if (phase !== 'phase-production-build' || target !== 'cloudflare') return;
      // A shared config may contain callbacks or Vite environments. Only
      // forward the options understood by both Next.js compilers.
      const {
        root = projectDir,
        mode,
        nodeCompat,
        exclude,
        overrides,
        registry,
      } = loadOptions(options, projectDir);
      const active = getRegistry(registry);
      if (
        !active.rules.length &&
        !active.builtins?.length &&
        !Object.keys(active.unsupported).length &&
        !Object.keys(overrides ?? {}).some((name) => !exclude?.includes(name))
      )
        return;
      // Both compilers must use the same snapshot as the generated filters.
      const settings: UpwindOptions = {
        root,
        mode,
        nodeCompat,
        exclude,
        overrides,
        registry: registry && active,
      };
      bundleCandidates(config, settings, active);
      if (process.env.TURBOPACK) {
        installTurbopack(config, settings, active);
      } else {
        const previous = config.webpack;
        config.webpack = function (base, ctx) {
          const result = previous ? previous.call(this, base, ctx) : base;
          if (ctx.isServer && !ctx.dev) {
            // Next's Edge runtime does not promise any Node modules. Keep
            // ordinary package and alias resolution for native-only imports.
            const edge = ctx.nextRuntime === 'edge' && nodeCompat === undefined;
            const plugin = edge
              ? nextWebpack({
                  ...settings,
                  exclude: [
                    ...(exclude ?? []),
                    ...runtimeRules
                      .filter((rule) => !rule.portable)
                      .flatMap((rule) => rule.sources)
                      .filter((id) => !overrides?.[id]),
                  ],
                })
              : nextWebpack(settings);
            result.plugins = [...(result.plugins ?? []), plugin];
          }
          return result;
        };
      }
    },
  };
}

export default phinbel;
