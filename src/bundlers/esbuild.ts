import { readFileSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';

import type { Plugin } from 'esbuild';

import { loadOptions, type PluginOptions } from '../config.js';
import { createResolver } from '../core.js';
import { workerWasm } from '../embedded-wasm.js';
import {
  browserDisabled,
  browserProbe,
  moduleExportsNamespace,
  utf8Entries,
} from '../esbuild-browser.js';
import { requestFilter, requestNames, transformFilter, xzAlias } from '../filters.js';
import { getRegistry, getSourceRules } from '../registry.js';
import { nativeBinding } from '../runtime-bindings.js';
import { moduleExportsProxy } from '../source-rules.js';
import { provides as workerProvides, workerTarget } from '../wrangler.js';

const adapters = join(import.meta.dirname, '../adapters/');
const commonJSNamespace = 'phinbel-commonjs';

// Shared with the root unplugin factory. The dedicated entry point doesn't
// need the other bundler integrations or their dependencies.
export function phinbel(inline: PluginOptions = {}): Plugin {
  return {
    name: 'phinbel',
    setup(build) {
      const { absWorkingDir = process.cwd(), conditions, format, platform } = build.initialOptions;
      const options = loadOptions(inline, absWorkingDir);
      const infer = options.nodeCompat === undefined && conditions?.includes('workerd');
      const registry = getRegistry(options.registry);
      const names = requestNames(options, registry);
      // A browser bundle defaults to IIFE. It cannot import node: URLs.
      const iife = format === 'iife' || (!format && (!platform || platform === 'browser'));
      const unverified = new Set<string>();
      // Read Worker metadata only for an active rule or a surviving
      // external import, and re-evaluate it on each rebuild.
      let state: ReturnType<typeof initialize> | undefined;
      function initialize() {
        const target = infer ? workerTarget(absWorkingDir) : undefined;
        const resolver = createResolver(options, {
          target,
          allowNative: !iife,
          unverified: infer
            ? (source, requirement) => unverified.add(source + ' requires ' + requirement)
            : undefined,
        });
        return { target, resolver };
      }
      if (infer) {
        build.onStart(() => {
          state = undefined;
          unverified.clear();
        });
        // esbuild's JS API only exposes surviving external imports in
        // the in-memory metafile, which callers need not request.
        build.initialOptions.metafile = true;
        build.onEnd(({ errors, metafile }) => {
          if (errors.length) return;
          // Check the output after tree-shaking. An installed shim, a
          // browser mapping or a removed import needs no runtime module.
          for (const output of Object.values(metafile?.outputs ?? {})) {
            for (const edge of output.imports) {
              if (
                edge.external &&
                edge.path.startsWith('node:') &&
                workerProvides((state ??= initialize()).target, edge.path) === undefined
              )
                unverified.add('The bundle imports ' + edge.path);
            }
          }
          if (!unverified.size) return;
          return {
            warnings: [
              {
                text:
                  [...unverified].sort().join('. ') +
                  '. Could not verify Worker compatibility. Set nodeCompat to true or false to match the runtime.',
              },
            ],
          };
        });
      }
      if (!names.size) return;
      const preserveUtf8 = utf8Entries(build, names);
      if (build.initialOptions.splitting) {
        build.onLoad({ filter: /.*/, namespace: commonJSNamespace }, ({ path, pluginData }) => ({
          contents:
            'export { default, ' + pluginData.join(', ') + ' } from ' + JSON.stringify(path),
          resolveDir: dirname(path),
        }));
      }
      if (
        preserveUtf8 ||
        getSourceRules(registry).some((rule) => rule.requireModuleExports && names.has(rule.name))
      ) {
        build.onLoad(
          { filter: /.*/, namespace: moduleExportsNamespace },
          ({ path, pluginData }) => ({
            contents:
              pluginData === 'default'
                ? 'module.exports = require(' + JSON.stringify(path) + ').default'
                : moduleExportsProxy(path),
            resolveDir: dirname(path),
          }),
        );
      }
      const sourceFilter = transformFilter(options, registry);
      // A disabled registry can still have project overrides. Those need
      // resolution only, without Wasm hooks or changes to the host's loaders.
      if (sourceFilter || registry.rules.some((r) => r.strategy === 'adapter' && names.has(r.name)))
        workerWasm(build);
      if (sourceFilter) {
        build.onLoad({ filter: sourceFilter, namespace: 'file' }, ({ path, suffix }) => {
          if (suffix) return;
          const files = new Set<string>();
          const { resolver } = (state ??= initialize());
          const contents = resolver.transform(path, readFileSync(path, 'utf8'), {
            fileDependencies: files,
          });
          if (contents !== undefined) return { contents, loader: 'js', watchFiles: [...files] };
        });
      }
      const filter = requestFilter(names, infer ? true : options.nodeCompat);
      build.onResolve({ filter }, async (args) => {
        if (!args.importer || args.pluginData === browserProbe) return;
        // The compat adapters themselves import workerd's built-ins.
        // A plain esbuild browser build has no resolver for those URLs.
        if (nativeBinding(args.path, args.importer)) return { path: args.path, external: true };
        if (!names.has(args.path) || xzAlias(options, args.path, build.initialOptions.alias))
          return;
        const { resolver } = (state ??= initialize());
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
        let path, errors, namespace, pluginData;
        try {
          path = resolver.resolve(
            args.path,
            args.importer,
            original.errors.length ? null : original.path,
            kind,
            {
              fileDependencies: inputs,
              missingDependencies: inputs,
              importCommonJS:
                build.initialOptions.splitting && args.kind === 'dynamic-import'
                  ? (file, names) => {
                      namespace = commonJSNamespace;
                      pluginData = names;
                      return file;
                    }
                  : undefined,
              requireModuleExports:
                args.kind === 'require-call'
                  ? (file) => {
                      namespace = moduleExportsNamespace;
                      return file;
                    }
                  : undefined,
            },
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
        if (
          !errors &&
          path?.startsWith(adapters) &&
          !Object.hasOwn(options.overrides ?? {}, args.path)
        ) {
          if (preserveUtf8?.(original.path, path, watchFiles)) {
            // Keep the CommonJS object itself as the require() result, while
            // the merged ESM namespace also exposes its named properties.
            if (args.kind === 'require-call' && path.endsWith('.cjs'))
              return {
                path: original.path,
                namespace: moduleExportsNamespace,
                pluginData: 'default',
                watchFiles,
              };
            return;
          }
          // Use the ESM re-export generated alongside the shipped adapter.
          if (
            build.initialOptions.splitting &&
            args.kind === 'dynamic-import' &&
            path.endsWith('.cjs')
          )
            path += '.mjs';
        }
        return { path, namespace, pluginData, errors, watchFiles };
      });
    },
  };
}

export default phinbel;
