import type { UnpluginOptions } from 'unplugin';

import { loadOptions, type PluginOptions } from './config.js';
import { createResolver } from './core.js';
import {
  matchesPattern,
  requestFilter,
  requestNames,
  transformFilter,
  xzAlias,
} from './filters.js';
import { getRegistry } from './registry.js';
import { rollupExports } from './rollup-exports.js';
import { runtimeSources } from './rules.js';
import { nativeBinding } from './runtime-bindings.js';
import { sourceFilter } from './source-rules.js';
import { workerTarget, type WorkerTarget } from './wrangler.js';

// Rollup-compatible hosts expose this.resolve; unplugin's common context does not.
interface RollupContext {
  environment?: {
    config: {
      build?: {
        outDir?: string;
        rollupOptions?: { output?: Output | Output[] };
        rolldownOptions?: { output?: Output | Output[] };
      };
      resolve: {
        conditions?: string[];
        alias?: { find: string | RegExp }[];
        external?: true | string[];
        builtins?: (string | RegExp)[];
      };
    };
  };
  resolve: (
    source: string,
    importer: string,
    options: object,
  ) => Promise<{
    id: string;
    external?: boolean;
    resolvedBy?: string;
    moduleSideEffects?: boolean | 'no-treeshake';
    meta?: { commonjs?: { resolved?: { id?: string } } };
  } | null>;
}

type Output = { format?: string };
type ViteConfig = NonNullable<RollupContext['environment']>['config'];
type ViteResolve = ViteConfig['resolve'];
function cloudflareEnvironment(resolve: ViteResolve) {
  return (
    resolve.conditions?.includes('workerd') &&
    resolve.builtins?.some((id) => typeof id === 'string' && id.startsWith('cloudflare:'))
  );
}

function provides(resolve: ViteResolve, id: string) {
  return !!resolve.builtins?.some((name) =>
    typeof name === 'string' ? name === id : matchesPattern(name, id),
  );
}

const rollupProbe = Symbol('phinbel');
interface ResolveEdge {
  kind?: string;
  custom?: {
    'node-resolve'?: { isRequire?: boolean; importee?: string; resolved?: { id: string } };
    [rollupProbe]?: { source: string; importer: string; handled: boolean };
  };
}

export function rollupHooks(framework: string, inline: PluginOptions = {}) {
  // Vite supplies the project directory after plugin creation. Leave the
  // filter broad until the first server environment selects the project.
  const filter = { id: /^[\w@-]/ };
  let probeFilter: typeof filter | undefined;
  let probes = 0;
  const transform = { id: sourceFilter };
  const exportsProbe = framework === 'rollup' ? rollupExports() : undefined;
  let rolldownAliases: unknown;
  let root: string | undefined;
  let state: ReturnType<typeof initialize> | undefined;
  function initialize() {
    const options = loadOptions(inline, root);
    const registry = getRegistry(options.registry);
    const names = requestNames(options, registry);
    // A Worker may supply native modules even without an explicit option.
    // Defer reading its configuration until a matching hook runs.
    filter.id = requestFilter(names, options.nodeCompat ?? true);
    if (framework === 'rollup' && names.size)
      probeFilter = { id: new RegExp(filter.id.source + String.raw`|^([a-zA-Z]:)?[\\/]`) };
    transform.id = transformFilter(options, registry) ?? /^$/;
    let select: ReturnType<typeof createSelector> | undefined;
    function forHost(host: RollupContext) {
      select ??= createSelector(options);
      return select(framework === 'vite' ? host.environment?.config : undefined);
    }
    return { options, names, forHost };
  }
  function createSelector(options: ReturnType<typeof loadOptions>) {
    const configured =
      options.nodeCompat === undefined
        ? workerTarget(
            root ?? options.root ?? process.cwd(),
            framework === 'vite' ? 'cloudflare' : 'wrangler',
          )
        : undefined;
    const make = (target?: WorkerTarget, allowNative?: boolean) => ({
      options,
      target,
      resolver: createResolver(options, { target, allowNative }),
    });
    const defaults = make(framework === 'vite' ? undefined : configured);
    // Cloudflare Vite can build several Workers with different flags in a
    // single invocation. Do not share a target across those environments.
    const environments = new WeakMap<ViteConfig, ReturnType<typeof make>>();
    function select(config?: ViteConfig) {
      if (!config) return defaults;
      const cached = environments.get(config);
      if (cached) return cached;
      const output = (config.build?.rolldownOptions ?? config.build?.rollupOptions)?.output;
      const globals = [output].flat().some((o) => o?.format === 'iife' || o?.format === 'umd');
      if (!config.resolve.conditions?.includes('workerd') || options.nodeCompat !== undefined) {
        if (!globals) return defaults;
        const current = make(undefined, false);
        environments.set(config, current);
        return current;
      }
      const vite = config.resolve;
      // Cloudflare's Build Output layout identifies the entry Worker even
      // when its Vite environment was renamed. Auxiliary Workers can have
      // different flags, and Vite lists zlib even with no_nodejs_zlib.
      const worker = config.build?.outDir
        ?.replaceAll('\\', '/')
        .match(/(?:^|\/)workers\/([^/]+)\/bundle(?:\/|$)/)?.[1];
      const target = cloudflareEnvironment(vite)
        ? {
            nodeCompat: provides(vite, 'node:stream'),
            globalBuffer: provides(vite, 'node:buffer'),
            fs:
              provides(vite, 'node:fs') &&
              ((!!worker && worker !== 'default') || configured?.fs !== false),
            zlib:
              (!worker || worker === 'default') &&
              provides(vite, 'node:zlib') &&
              configured?.zlib === true,
          }
        : configured;
      const current = make(target, !globals);
      environments.set(config, current);
      return current;
    }
    return select;
  }
  if (framework === 'rolldown' || framework === 'rollup') state = initialize();
  const hooks = {
    name: 'phinbel',
    enforce: 'pre',
    rollup: exportsProbe && {
      ...exportsProbe.hooks,
      buildStart() {
        if (!probes) hooks.resolveId.filter = filter;
      },
    },
    rolldown: {
      options(config) {
        rolldownAliases = config.resolve?.alias;
      },
    },
    vite: {
      apply: 'build',
      configResolved(config) {
        root = config.root;
        state = undefined;
      },
      applyToEnvironment(env) {
        if (env.config.consumer !== 'server') return false;
        const { options } = (state ??= initialize());
        return options.environments?.includes(env.name) ?? true;
      },
    },
    transform: {
      filter: transform,
      handler(this: { addWatchFile(id: string): void }, code, id) {
        const { resolver } = (state ??= initialize()).forHost(this as unknown as RollupContext);
        const files = new Set<string>();
        const result = resolver.transform(id, code, { fileDependencies: files });
        for (const file of files) this.addWatchFile(file);
        return result;
      },
    },
    resolveId: {
      // node-resolve calls us again with an absolute path only during a
      // candidate probe. Keep the broad filter for wrappers that snapshot
      // hooks before buildStart. Rollup caches each filter by identity.
      filter: probeFilter ?? filter,
      // Cloudflare's Rolldown plugin marks built-ins external in a pre
      // hook. Run in that phase too so we can supplement native modules.
      ...(framework === 'vite' ? { order: 'pre' as const } : {}),
      async handler(this: { addWatchFile(id: string): void }, source, importer, context) {
        if (!importer) return;
        if (nativeBinding(source, importer)) return { id: source, external: true };
        const host = this as unknown as RollupContext;
        const edge = (context ?? {}) as ResolveEdge;
        const node = edge.custom?.['node-resolve'];
        const parent = edge.custom?.[rollupProbe];
        const { names, forHost } = (state ??= initialize());
        // If a nearer XZ wrapper appears later it must win over both the
        // adapter and a previously selected hoisted copy on the next build.
        const watch = { add: (file: string) => this.addWatchFile(file) };
        const xzFiles =
          source === 'node-liblzma' || parent?.source === 'node-liblzma'
            ? { fileDependencies: watch, missingDependencies: watch }
            : undefined;
        // node-resolve asks plugins about the absolute file a second time. The
        // CommonJS plugin will eagerly load that result, including any native
        // dependencies, before the outer resolve() returns. Redirect this one
        // nested probe after letting the host check for aliases and externals.
        if (
          parent &&
          parent.importer === importer &&
          parent.source === node?.importee &&
          node.resolved?.id === source
        ) {
          const selected = await host.resolve(source, importer, { ...context, skipSelf: true });
          if (!selected || selected.external || selected.id !== source) return;
          parent.handled = true;
          return forHost(host).resolver.resolve(
            parent.source,
            importer,
            source,
            undefined,
            xzFiles,
          );
        }
        if (!names.has(source)) return;
        const { resolver, options: settings, target } = forHost(host);
        if (xzAlias(settings, source, host.environment?.config.resolve.alias ?? rolldownAliases))
          return;
        if (!('resolve' in this)) return resolver.resolve(source, importer);
        // Rolldown reports kind directly. Rollup's CommonJS plugin supplies a custom flag.
        const kind = edge.kind === 'require-call' || node?.isRequire ? 'require' : undefined;
        const vite =
          framework === 'vite' && runtimeSources.has(source)
            ? host.environment?.config.resolve
            : undefined;
        if (vite?.external === true || vite?.external?.includes(source)) return;
        if (
          vite?.alias?.some(({ find }) =>
            typeof find === 'string'
              ? source === find || source.startsWith(find + '/')
              : matchesPattern(find, source),
          )
        )
          return;
        const workerd = vite && vite.conditions?.includes('workerd');
        const portable = workerd && !provides(vite, source);
        const native =
          settings.nodeCompat ??
          (workerd && !target ? provides(vite, runtimeSources.get(source)!.host) : undefined);
        // Cloudflare Vite registers a warning and externalizes the import even
        // on a probe when Node support is off. Its environment already lists the
        // built-ins workerd will provide. Respect native iterator modules if
        // a future version exposes them directly.
        if (vite && cloudflareEnvironment(vite)) {
          if ((native ?? target?.nodeCompat) && source.endsWith('/iter') && provides(vite, source))
            return;
          return resolver.resolve(source, importer, null, kind, undefined, native);
        }
        const probe = { source, importer, handled: false };
        const options = { ...context, skipSelf: true };
        const resolveOriginal = async () => {
          if (!probeFilter || (kind && source !== 'node-liblzma'))
            return host.resolve(source, importer, options);
          hooks.resolveId.filter = probeFilter;
          probes++;
          try {
            return await host.resolve(source, importer, {
              ...options,
              custom: { ...edge.custom, [rollupProbe]: probe },
            });
          } finally {
            // Concurrent probes may finish in any order.
            probes--;
            if (!probes) hooks.resolveId.filter = filter;
          }
        };
        const conditionalRoot =
          (source === 'node-liblzma' && kind === 'require') || source === 'crypto-random-string';
        // These rules transform the selected file. If there is no verified
        // fallback, leave Rollup to resolve it once, with normal diagnostics.
        if (
          exportsProbe &&
          source === 'crypto-random-string' &&
          !settings.overrides?.[source] &&
          !(
            settings.registry &&
            (settings.registry.rules?.some((r) => r.name === source) ||
              settings.registry.unsupported?.[source])
          )
        ) {
          const files = new Set<string>();
          const entry = resolver.resolve(source, importer, null, kind, { fileDependencies: files });
          if (!entry) return;
          const selected = await exportsProbe.resolve(
            source,
            importer,
            entry,
            files,
            resolveOriginal,
          );
          if (selected === entry) for (const file of files) this.addWatchFile(file);
          return selected;
        }
        let original;
        try {
          if (
            exportsProbe &&
            (source === 'nanoid' || source === 'node-liblzma') &&
            !settings.overrides?.[source]
          ) {
            // Allow the host to select an alias first. Only emit a recovery
            // finding when the selected root really needs to be replaced.
            const files = new Set<string>();
            const selected = await exportsProbe.resolve(
              source,
              importer,
              () =>
                resolver.resolve(source, importer, null, kind, {
                  fileDependencies: files,
                  missingDependencies: files,
                }),
              files,
              resolveOriginal,
            );
            if (typeof selected === 'string') {
              for (const file of files) this.addWatchFile(file);
              return selected;
            }
            if (!selected) return;
            original = selected;
          } else original = await resolveOriginal();
        } catch (error) {
          // Vite throws instead of returning null for unmatched export conditions.
          // Leave other host errors, and releases we don't recognize, intact.
          if (
            framework === 'vite' &&
            error instanceof Error &&
            error.message.includes('rolldown:vite-resolve') &&
            ((conditionalRoot &&
              error.message.includes('"." is not exported under the conditions')) ||
              (source === 'nanoid' &&
                error.message.includes('"exports" cannot contain some keys starting with')))
          ) {
            const files = new Set<string>();
            const entry = resolver.resolve(source, importer, null, kind, {
              fileDependencies: files,
            });
            if (entry) {
              for (const file of files) this.addWatchFile(file);
              return entry;
            }
          }
          throw error;
        }
        if (original?.external) {
          if (original.id !== source || !runtimeSources.has(source)) return;
          // Vite SSR and node-resolve externalize Node built-ins by default.
          // Cloudflare's Vite environment lists the ones supplied by workerd.
          // Keep explicit externals and redirects owned by other plugins.
          if (framework === 'rollup') {
            if (original.resolvedBy !== 'rollup') return;
            // node-resolve returns false for built-ins, just like a project
            // external. Recheck with its built-in decision already supplied.
            const checked = await host.resolve(source, importer, {
              ...options,
              custom: { ...edge.custom, 'node-resolve': { ...node, resolved: { id: source } } },
            });
            if (!checked || checked.external || checked.id !== source) return;
            return resolver.resolve(source, importer, null, kind);
          }
          // Rolldown alone doesn't externalize built-ins for a Worker. Vite
          // marks its own built-ins as side-effect-free, unlike a project
          // plugin returning an external module.
          if (!vite || original.moduleSideEffects === true) return;
          if (original.resolvedBy && original.resolvedBy !== 'rollup') return;
          if (settings.nodeCompat !== undefined || target || portable || native)
            return resolver.resolve(source, importer, null, kind, undefined, native);
          return;
        }
        if (probe.handled) return original;
        if (!original) return resolver.resolve(source, importer, null, kind, xzFiles, native);
        // node-resolve probes were handled above. A different Rollup
        // plugin can explicitly select an alias for the same package.
        if (
          framework === 'rollup' &&
          source === 'node-liblzma' &&
          !settings.overrides?.[source] &&
          original.resolvedBy &&
          original.resolvedBy !== 'node-resolve'
        )
          return;
        // @rollup/plugin-commonjs can return a virtual import proxy. Its
        // metadata retains the entry that was selected before wrapping.
        const file = original.meta?.commonjs?.resolved?.id ?? original.id;
        return resolver.resolve(source, importer, file, kind, xzFiles);
      },
    },
  } satisfies UnpluginOptions;
  return hooks;
}
