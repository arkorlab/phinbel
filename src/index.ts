import { statSync } from 'node:fs';

import { createUnplugin } from 'unplugin';

import { loadOptions, type PluginOptions } from './config.js';
import { createResolver } from './core.js';
import { browserDisabled } from './esbuild-browser.js';
import { applyRspack } from './rspack.js';
import { webpackHooks } from './webpack.js';

export { createResolver, validateOptions, type Finding, type Options } from './core.js';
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
  resolve: (
    source: string,
    importer: string,
    options: object,
  ) => Promise<{
    id: string;
    external?: unknown;
    meta?: { commonjs?: { resolved?: { id?: string } } };
  } | null>;
}

export const phinbel = createUnplugin<PluginOptions | undefined, false>((inline = {}, meta) => {
  const name = 'phinbel';

  if (meta.framework === 'webpack') {
    return webpackHooks(createResolver(loadOptions(inline, meta.webpack.compiler.context)));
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
          const resolver = createResolver(loadOptions(inline, build.initialOptions.absWorkingDir));
          const probe = Symbol('phinbel');
          build.onResolve({ filter: /^[\w@-]/ }, async (args) => {
            if (!args.importer || args.pluginData === probe || !resolver.has(args.path)) return;
            const original = await build.resolve(args.path, {
              kind: args.kind,
              resolveDir: args.resolveDir,
              importer: args.importer,
              namespace: args.namespace,
              with: args.with,
              pluginData: probe,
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
              );
            } catch (error) {
              // Keep watching missing candidates even when no override resolves yet.
              const text = error instanceof Error ? error.message : String(error);
              errors = [{ text, detail: error }];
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
    async resolveId(source, importer, context) {
      const { resolver } = (state ??= initialize());
      if (!importer || !resolver.has(source)) return;
      if (!('resolve' in this)) return resolver.resolve(source, importer);
      const host = this as unknown as RollupContext;
      const original = await host.resolve(source, importer, { ...context, skipSelf: true });
      if (original?.external) return;
      // Rolldown reports kind directly. Rollup's CommonJS plugin supplies a custom flag.
      const edge = context as {
        kind?: string;
        custom?: { 'node-resolve'?: { isRequire?: boolean } };
      };
      const kind =
        edge.kind === 'require-call' || edge.custom?.['node-resolve']?.isRequire
          ? 'require'
          : undefined;
      if (!original) return resolver.resolve(source, importer, null, kind);
      // @rollup/plugin-commonjs can return a virtual import proxy. Its
      // metadata retains the entry that was selected before wrapping.
      const file = original.meta?.commonjs?.resolved?.id ?? original.id;
      return resolver.resolve(source, importer, file, kind);
    },
  };
});

export default phinbel;
