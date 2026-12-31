import type { UnpluginOptions } from 'unplugin';

import { loadOptions, type PluginOptions } from './config.js';
import { createResolver } from './core.js';
import { requestFilter, requestNames, transformFilter } from './filters.js';
import { getRegistry } from './registry.js';
import { runtimeSources } from './rules.js';
import { nativeBinding } from './runtime-bindings.js';
import { sourceFilter } from './source-rules.js';

// Rollup-compatible hosts expose this.resolve; unplugin's common context does not.
interface RollupContext {
  environment?: {
    config: {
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
  const transform = { id: sourceFilter };
  let root: string | undefined;
  let state: ReturnType<typeof initialize> | undefined;
  function initialize() {
    const options = loadOptions(inline, root);
    const registry = getRegistry(options.registry);
    const names = requestNames(options, registry);
    filter.id = requestFilter(names, framework, options.nodeCompat);
    transform.id = transformFilter(options, registry) ?? /^$/;
    return { options, resolver: createResolver(options) };
  }
  if (framework === 'rolldown' || framework === 'rollup') state = initialize();
  return {
    name: 'phinbel',
    enforce: 'pre',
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
        const { resolver } = (state ??= initialize());
        const files = new Set<string>();
        const result = resolver.transform(id, code, { fileDependencies: files });
        for (const file of files) this.addWatchFile(file);
        return result;
      },
    },
    resolveId: {
      filter,
      // Cloudflare's Rolldown plugin marks built-ins external in a pre
      // hook. Run in that phase too so we can supplement native modules.
      ...(framework === 'vite' ? { order: 'pre' as const } : {}),
      async handler(this: object, source, importer, context) {
        const { resolver, options: settings } = (state ??= initialize());
        if (!importer) return;
        if (nativeBinding(source, importer)) return { id: source, external: true };
        const host = this as RollupContext;
        const edge = (context ?? {}) as ResolveEdge;
        const node = edge.custom?.['node-resolve'];
        const parent = edge.custom?.[rollupProbe];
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
          return resolver.resolve(parent.source, importer, source);
        }
        if (!resolver.has(source)) return;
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
              : find.test(source),
          )
        )
          return;
        const workerd = vite?.conditions?.includes('workerd');
        const provides = (id: string) =>
          vite?.builtins?.some((name) => (typeof name === 'string' ? name === id : name.test(id)));
        const portable = workerd && !provides(source);
        const native =
          settings.nodeCompat ??
          (workerd ? !!provides(runtimeSources.get(source)!.host) : undefined);
        // Cloudflare Vite registers a warning and externalizes the import even
        // on a probe when Node support is off. Its environment already lists the
        // built-ins workerd will provide. Respect native iterator modules if
        // a future version exposes them directly.
        if (
          workerd &&
          vite?.builtins?.some((id) => typeof id === 'string' && id.startsWith('cloudflare:'))
        ) {
          if (native && source.endsWith('/iter') && provides(source)) return;
          return resolver.resolve(source, importer, null, kind, undefined, native);
        }
        const probe = { source, importer, handled: false };
        const options = { ...context, skipSelf: true };
        let original;
        try {
          original = await host.resolve(
            source,
            importer,
            framework === 'rollup' && !kind
              ? { ...options, custom: { ...edge.custom, [rollupProbe]: probe } }
              : options,
          );
        } catch (error) {
          // Vite throws instead of returning null for an import-only root.
          // Leave other host errors, and releases we don't recognize, intact.
          if (
            framework === 'vite' &&
            source === 'node-liblzma' &&
            kind === 'require' &&
            error instanceof Error &&
            error.message.includes('rolldown:vite-resolve') &&
            error.message.includes('"." is not exported under the conditions')
          ) {
            const entry = resolver.resolve(source, importer, null, kind);
            if (entry) return entry;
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
          if (settings.nodeCompat !== undefined || portable || native)
            return resolver.resolve(source, importer, null, kind, undefined, native);
          return;
        }
        if (probe.handled) return original;
        if (!original) return resolver.resolve(source, importer, null, kind, undefined, native);
        // @rollup/plugin-commonjs can return a virtual import proxy. Its
        // metadata retains the entry that was selected before wrapping.
        const file = original.meta?.commonjs?.resolved?.id ?? original.id;
        return resolver.resolve(source, importer, file, kind);
      },
    },
  } satisfies UnpluginOptions;
}
