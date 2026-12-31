import { readFileSync, statSync } from 'node:fs';

import type { Plugin } from 'esbuild';

import { loadOptions, type PluginOptions } from '../config.js';
import { createResolver } from '../core.js';
import { browserDisabled, browserProbe } from '../esbuild-browser.js';
import { requestFilter, requestNames, transformFilter } from '../filters.js';
import { getRegistry } from '../registry.js';
import { runtimeSources } from '../rules.js';
import { nativeBinding } from '../runtime-bindings.js';
import type { wranglerTarget } from '../wrangler.js';

// Shared with the root unplugin factory. The dedicated entry point doesn't
// need the other bundler integrations or their dependencies.
export function phinbel(inline: PluginOptions = {}): Plugin {
  return {
    name: 'phinbel',
    setup(build) {
      const { absWorkingDir = process.cwd(), conditions } = build.initialOptions;
      const options = loadOptions(inline, absWorkingDir);
      const registry = getRegistry(options.registry);
      const names = requestNames(options, registry);
      if (!names.size) return;
      const resolver = createResolver(options);
      const sourceFilter = transformFilter(options, registry);
      if (sourceFilter) {
        build.onLoad({ filter: sourceFilter, namespace: 'file' }, ({ path, suffix }) => {
          if (suffix) return;
          const files = new Set<string>();
          const contents = resolver.transform(path, readFileSync(path, 'utf8'), {
            fileDependencies: files,
          });
          if (contents !== undefined) return { contents, loader: 'js', watchFiles: [...files] };
        });
      }
      // Wrangler can enable Node APIs and disable native zlib independently.
      // Read its config once, only if a runtime import actually needs it.
      const infer = options.nodeCompat === undefined && conditions?.includes('workerd');
      let worker: Promise<ReturnType<typeof wranglerTarget>> | undefined;
      const filter = requestFilter(names, 'esbuild', infer ? true : options.nodeCompat);
      build.onResolve({ filter }, async (args) => {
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
          args.kind === 'require-call' || args.kind === 'require-resolve' ? 'require' : 'import';
        const inputs = new Set<string>();
        if (
          !original.errors.length &&
          browserDisabled(build.initialOptions, args, original.path, inputs)
        ) {
          // Leave esbuild in charge of emitting its disabled module.
          return;
        }
        const runtime = runtimeSources.get(args.path);
        const target =
          infer && runtime
            ? await (worker ??= import('../wrangler.js').then(({ wranglerTarget }) =>
                wranglerTarget(absWorkingDir),
              ))
            : undefined;
        let path, errors;
        try {
          path = resolver.resolve(
            args.path,
            args.importer,
            original.errors.length ? null : original.path,
            kind,
            { fileDependencies: inputs, missingDependencies: inputs },
            target ? target.zlib || runtime?.host !== 'node:zlib' : undefined,
          );
        } catch (error) {
          // Keep watching missing candidates even when no override resolves yet.
          const text = error instanceof Error ? error.message : String(error);
          errors = [{ text, detail: error }];
          // esbuild ignores watchFiles on an empty resolution. Attach the
          // error to the original file when one was selected.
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
  };
}

export default phinbel;
