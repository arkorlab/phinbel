import { readFileSync, statSync } from 'node:fs';

import { createUnplugin } from 'unplugin';

import { loadOptions, type PluginOptions } from './config.js';
import { createResolver } from './core.js';
import { workerWasm } from './embedded-wasm.js';
import { browserDisabled, browserProbe } from './esbuild-browser.js';
import { applyRspack } from './rspack.js';
import { runtimeSources } from './rules.js';
import { nativeBinding } from './runtime-bindings.js';
import { sourceFilter } from './source-rules.js';
import { webpackHooks } from './webpack.js';
import { wranglerTarget } from './wrangler.js';

export { createResolver, validateOptions, type Finding, type Options } from './core.js';
export { sourceRules } from './rules.js';
export { defineConfig, type PluginOptions } from './config.js';
export {
  defaultRegistry,
  defineRegistry,
  rules,
  unsupported,
  type CompatibilityRegistry,
  type CompatibilityRule,
} from './registry.js';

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

export const phinbel = createUnplugin<PluginOptions | undefined, false>((inline = {}, meta) => {
  const name = 'phinbel';

  if (meta.framework === 'webpack') {
    return webpackHooks(loadOptions(inline, meta.webpack.compiler.context));
  }
  if (meta.framework === 'rspack' || meta.framework === 'rsbuild') {
    const apply = (compiler: import('@rspack/core').Compiler) => {
      const options = loadOptions(inline, compiler.context);
      applyRspack(compiler, createResolver(options), options);
    };
    return {
      name,
      rspack: apply,
      // unplugin skips its native rspack hook for the Rsbuild host.
      rsbuild: {
        setup(api) {
          api.modifyRspackConfig((config) => {
            config.plugins.push({ apply });
          });
        },
      },
    };
  }

  if (meta.framework === 'esbuild') {
    return {
      name,
      esbuild: {
        setup(build) {
          workerWasm(build);
          const { absWorkingDir = process.cwd(), conditions } = build.initialOptions;
          const options = loadOptions(inline, absWorkingDir);
          const resolver = createResolver(options);
          // The CLI sets the workerd condition. A local Wrangler config can
          // provide Node built-ins while independently disabling native zlib.
          const worker =
            options.nodeCompat === undefined && conditions?.includes('workerd')
              ? wranglerTarget(absWorkingDir)
              : undefined;
          build.onLoad({ filter: sourceFilter, namespace: 'file' }, ({ path, suffix }) => {
            if (suffix) return;
            const files = new Set<string>();
            const contents = resolver.transform(path, readFileSync(path, 'utf8'), {
              fileDependencies: files,
            });
            if (contents !== undefined) return { contents, loader: 'js', watchFiles: [...files] };
          });
          build.onResolve({ filter: /^[\w@-]/ }, async (args) => {
            if (!args.importer || args.pluginData === browserProbe) return;
            // The compat adapters themselves import workerd's built-ins.
            // A plain esbuild browser build has no resolver for those URLs.
            if (nativeBinding(args.path, args.importer)) return { path: args.path, external: true };
            if (!resolver.has(args.path)) return;
            const original = await build.resolve(args.path, {
              kind: args.kind,
              resolveDir: args.resolveDir,
              importer: args.importer,
              namespace: args.namespace,
              with: args.with,
              pluginData: browserProbe,
            });
            if (original.external || original.suffix) return;
            if (!original.errors.length && original.namespace !== 'file') return;
            const kind =
              args.kind === 'require-call' || args.kind === 'require-resolve'
                ? 'require'
                : 'import';
            const inputs = new Set<string>();
            if (
              !original.errors.length &&
              browserDisabled(build.initialOptions, args, original.path, inputs)
            ) {
              // Leave esbuild in charge of emitting its disabled module.
              return;
            }
            let path, errors;
            try {
              path = resolver.resolve(
                args.path,
                args.importer,
                original.errors.length ? null : original.path,
                kind,
                { fileDependencies: inputs, missingDependencies: inputs },
                worker
                  ? worker.zlib || runtimeSources.get(args.path)?.host !== 'node:zlib'
                  : undefined,
              );
            } catch (error) {
              // Keep watching missing candidates even when no override resolves yet.
              const text = error instanceof Error ? error.message : String(error);
              errors = [{ text, detail: error }];
              // esbuild ignores watchFiles on an empty resolution. Attach
              // the error to the original file when one was selected.
              if (!original.path) return { errors };
              path = original.path;
            }
            if (!path && !errors) return;
            // enhanced-resolve also records ancestor directories up to the filesystem
            // root. Watch only individual files, including absent higher-priority ones.
            const watchFiles = [...inputs].filter(
              (file) => !statSync(file, { throwIfNoEntry: false })?.isDirectory(),
            );
            return { path, errors, watchFiles };
          });
        },
      },
    };
  }

  // Vite supplies its final root after plugin creation. Other Rollup-style
  // hosts use the working directory unless a config file is selected.
  let root: string | undefined;
  let state: ReturnType<typeof initialize> | undefined;
  function initialize() {
    const options = loadOptions(inline, root);
    return { options, resolver: createResolver(options) };
  }
  return {
    name,
    enforce: 'pre',
    vite: {
      apply: 'build',
      configResolved(config) {
        root = config.root;
        state = undefined;
      },
      applyToEnvironment(env) {
        const { options } = (state ??= initialize());
        return (
          env.config.consumer === 'server' && (options.environments?.includes(env.name) ?? true)
        );
      },
    },
    transformInclude(id) {
      return sourceFilter.test(id);
    },
    transform(code, id) {
      const { resolver } = (state ??= initialize());
      const files = new Set<string>();
      const result = resolver.transform(id, code, { fileDependencies: files });
      for (const file of files) this.addWatchFile(file);
      return result;
    },
    resolveId: {
      // Cloudflare's Rolldown plugin marks built-ins external in a pre
      // hook. Run in that phase too so we can supplement native modules.
      ...(meta.framework === 'vite' ? { order: 'pre' as const } : {}),
      async handler(source, importer, context) {
        const { resolver, options: settings } = (state ??= initialize());
        if (!importer) return;
        if (nativeBinding(source, importer)) return { id: source, external: true };
        const host = this as unknown as RollupContext;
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
          meta.framework === 'vite' && runtimeSources.has(source)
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
            meta.framework === 'rollup' && !kind
              ? { ...options, custom: { ...edge.custom, [rollupProbe]: probe } }
              : options,
          );
        } catch (error) {
          // Vite throws instead of returning null for an import-only root.
          // Leave other host errors, and releases we don't recognize, intact.
          if (
            meta.framework === 'vite' &&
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
          if (meta.framework === 'rollup') {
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
  };
});

export default phinbel;
