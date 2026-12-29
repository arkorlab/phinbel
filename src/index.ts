import { hash } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import { isAbsolute } from 'node:path';

import type { Plugin as RolldownPlugin } from 'rolldown';
import { createUnplugin } from 'unplugin';

import { loadOptions, type PluginOptions } from './config.js';
import { createResolver, type Options } from './core.js';
import { browserDisabled } from './esbuild-browser.js';
import { applyRspack } from './rspack.js';
import { sourceFilter } from './source-rules.js';
import { webpackHooks } from './webpack.js';

export {
  createResolver,
  rules,
  sourceRules,
  validateOptions,
  type Finding,
  type Options,
} from './core.js';
export { defineConfig, type PluginOptions } from './config.js';

// Rollup-compatible hosts expose this.resolve; unplugin's common context does not.
interface RollupContext {
  resolve: (
    source: string,
    importer: string,
    options: object,
  ) => Promise<{
    id: string;
    external?: boolean;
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

// Returning plugin errors keeps esbuild's import locations without printing
// an internal callback stack for a strict-mode compatibility diagnostic.
function esbuildError(error: unknown) {
  const text = error instanceof Error ? error.message : String(error);
  return { errors: [{ text, detail: error }] };
}

function hasLocalOverride({ mode, overrides, exclude }: Options) {
  if (mode === 'audit' || !overrides) return false;
  return Object.entries(overrides).some(
    ([source, target]) =>
      !exclude?.includes(source) && (isAbsolute(target) || /^\.{1,2}(?:[\\/]|$)/u.test(target)),
  );
}

// During development, Vite pre-bundles dependencies before the server can
// transform them. The optimizer gets absolute entry files, then normal imports
// inside those entries. Keep its cache separate across Phinbel configurations.
function optimizerPlugins(options: Options): RolldownPlugin[] {
  const resolver = createResolver(options);
  const key = hash('sha256', JSON.stringify(options)).slice(0, 16);
  return [
    {
      name: 'phinbel:entries:' + key,
      async resolveId(id, importer, { isEntry }) {
        // Linked packages can resolve outside node_modules. resolveEntry checks
        // the manifest and the selected file before applying a rule.
        if (!isEntry || importer || !isAbsolute(id)) return;
        const original = await this.resolve(id, undefined, { skipSelf: true });
        if (!original || original.external || original.id !== id) return;
        return resolver.resolveEntry(id, 'import', {
          // Without an importer Vite looks up the original optimizer input.
          // A different condition's root can be a subpath in this environment.
          isPackageRoot: async (source) => {
            const entry = await this.resolve(source, undefined, { skipSelf: true });
            return entry?.id === id && !entry.external;
          },
        });
      },
    },
    phinbel.rolldown({ ...options, configFile: false }),
  ];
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
          const options = loadOptions(inline, build.initialOptions.absWorkingDir);
          const resolver = createResolver(options);
          // With default browser main fields, esbuild can switch an earlier
          // import from module to main when it sees a require of the same copy.
          // Returning a path from onResolve loses that pairing. Forward the
          // verified SDK entries at load time so esbuild still picks the decoder.
          const utf8 = new Map<string, { contents: string; watchFiles: string[] }>();
          const sdkEntry = /[\\/]dist-(es|cjs)[\\/]index\.js$/;
          build.onStart(() => utf8.clear());
          build.onLoad({ filter: sdkEntry, namespace: 'file' }, ({ path, suffix }) => {
            if (!suffix) return utf8.get(path);
          });
          build.onLoad({ filter: sourceFilter, namespace: 'file' }, ({ path, suffix }) => {
            if (suffix) return;
            const files = new Set<string>();
            try {
              const contents = resolver.transform(path, readFileSync(path, 'utf8'), {
                fileDependencies: files,
              });
              if (contents !== undefined) return { contents, loader: 'js', watchFiles: [...files] };
            } catch (error) {
              return esbuildError(error);
            }
          });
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
            let path;
            try {
              path = resolver.resolve(
                args.path,
                args.importer,
                original.errors.length ? null : original.path,
                kind,
                { fileDependencies: inputs, missingDependencies: inputs },
              );
            } catch (error) {
              return esbuildError(error);
            }
            // esbuild ignores watchFiles and emits a warning without a path.
            if (!path) return;
            // enhanced-resolve also records ancestor directories up to the filesystem
            // root. Watch only individual files, including absent higher-priority ones.
            const watchFiles = [...inputs].filter(
              (file) => !statSync(file, { throwIfNoEntry: false })?.isDirectory(),
            );
            if (
              path &&
              (build.initialOptions.platform ?? 'browser') === 'browser' &&
              !build.initialOptions.mainFields &&
              !options.overrides?.[args.path] &&
              (args.path === '@aws-sdk/util-utf8' || args.path === '@smithy/util-utf8') &&
              sdkEntry.test(original.path)
            ) {
              const target = JSON.stringify(path);
              const contents = path.endsWith('.cjs')
                ? 'module.exports = require(' + target + ')'
                : 'export * from ' + target;
              utf8.set(original.path, { contents, watchFiles });
              return;
            }
            return { path, watchFiles };
          });
        },
      },
    };
  }

  // Vite supplies its final root after plugin creation. Other Rollup-style
  // hosts use the working directory unless a config file is selected.
  let root: string | undefined;
  let building = false;
  let state: ReturnType<typeof initialize> | undefined;
  function initialize() {
    const options = loadOptions(inline, root);
    if (root) options.root ??= root;
    return { options, resolver: createResolver(options) };
  }
  return {
    name,
    enforce: 'pre',
    vite: {
      apply: (_, env) => !env.isPreview,
      configResolved(config) {
        root = config.root;
        building = config.command === 'build';
        state = undefined;
        if (building) return;
        for (const [name, env] of Object.entries(config.environments)) {
          if (env.consumer !== 'server' || !env.resolve.conditions.includes('workerd')) continue;
          const optimizer = env.optimizeDeps.rolldownOptions;
          if (!optimizer) continue;
          const { options } = (state ??= initialize());
          if (options.environments && !options.environments.includes(name)) continue;
          // The lockfile and plugin options do not change when developers
          // edit a local adapter or one of its imports between server runs.
          if (hasLocalOverride(options)) env.optimizeDeps.force = true;
          optimizer.plugins = [optimizer.plugins, ...optimizerPlugins(options)];
        }
      },
      applyToEnvironment(env) {
        if (!building || env.config.consumer !== 'server') return false;
        const { options } = (state ??= initialize());
        return options.environments?.includes(env.name) ?? true;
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
    async resolveId(source, importer, context) {
      const { resolver } = (state ??= initialize());
      if (!importer) return;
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
      const probe = { source, importer, handled: false };
      const options = { ...context, skipSelf: true };
      const original = await host.resolve(
        source,
        importer,
        meta.framework === 'rollup' && !kind
          ? { ...options, custom: { ...edge.custom, [rollupProbe]: probe } }
          : options,
      );
      if (original?.external) return;
      if (probe.handled) return original;
      if (!original) return resolver.resolve(source, importer, null, kind);
      // @rollup/plugin-commonjs can return a virtual import proxy. Its
      // metadata retains the entry that was selected before wrapping.
      const file = original.meta?.commonjs?.resolved?.id ?? original.id;
      return resolver.resolve(source, importer, file, kind);
    },
  };
});

export default phinbel;
