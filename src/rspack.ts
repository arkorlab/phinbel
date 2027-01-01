import { statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';

import type { Compiler } from '@rspack/core';

import { createResolver, type Options } from './core.js';
import { requestNames } from './filters.js';
import { getRegistry } from './registry.js';
import { workerExternal } from './runtime-bindings.js';
import { sourceLoader } from './webpack.js';

type Resolver = ReturnType<typeof createResolver>;
type Category = 'esm' | 'commonjs';
const name = 'phinbel';
const privateId = (source: string) => '\0phinbel/' + source + '/';

// Rspack 2 omits dependencyType from normalModuleFactory.resolve. Only its
// native resolver can distinguish two edges for the same (issuer, request).
// Give it exact aliases for a private request, not for the public package name,
// so probes, other plugins and unrelated subpaths still see the original.
export function applyRspack(compiler: Compiler, resolver: Resolver, options: Options) {
  const registry = getRegistry(options.registry);
  const loader = sourceLoader(options, registry);
  if (loader) compiler.options.module.rules.unshift(loader);
  // Most source edits only need the loader. Two import-only XZ releases
  // also need a root lookup for require().
  const sources = requestNames(options, registry, []);
  if (resolver.has('node-liblzma')) sources.add('node-liblzma');
  if (!sources.size) return;

  const routes = new Map<string, Category | 'both'>();
  // The native alias table is frozen on the first build. Point it to
  // virtual package directories so each live lookup can select a new file
  // before Rspack applies its loader and parser rules.
  const virtual = new compiler.rspack.experiments.VirtualModulesPlugin({});
  const current = new Map<string, string>();
  // Alias paths resolve from the issuer. A nested dependency can select a
  // different installed copy of the same package for the same category.
  const directory = (category: Category, source: string) =>
    './.phinbel/' + encodeURIComponent(source) + '/' + category;
  if (options.mode !== 'audit') {
    virtual.apply(compiler);
    const byDependency = (compiler.options.resolve.byDependency ??= {});
    for (const category of ['esm', 'commonjs'] as const) {
      const branch = (byDependency[category] ??= {});
      const fields = branch.mainFields ?? compiler.options.resolve.mainFields;
      // Even with mainFields disabled, only our private manifests should
      // opt into directory entry resolution.
      if (fields?.length === 0) branch.mainFields = ['\0phinbel/entry'];
      const alias = { ...branch.alias };
      for (const source of sources) {
        const id = privateId(source);
        // An ignored or query-qualified edge keeps its original lookup, even
        // if the other category is redirected in the very same source file.
        alias[id + (category === 'esm' ? 'commonjs$' : 'esm$')] = source;
        const dir = directory(category, source);
        alias[id + category + '$'] = dir;
        alias[id + 'both$'] = dir;
      }
      branch.alias = alias;
    }
  }

  const key = (issuer: string, layer: string | null | undefined, request: string) =>
    JSON.stringify([issuer, layer, request]);

  // A private manifest hides the other candidates from Rspack. Keep their
  // paths across incremental builds that reuse this resolution entirely.
  const inputs = new Map<string, Set<string>>();
  compiler.hooks.afterCompile.tap(name, (compilation) => {
    for (const paths of inputs.values()) {
      for (const path of paths) {
        const stat = statSync(path, { throwIfNoEntry: false });
        if (!stat) compilation.missingDependencies.add(path);
        else if (stat.isFile()) compilation.fileDependencies.add(path);
      }
    }
  });
  compiler.hooks.watchRun.tap(name, () => {
    // Watching a candidate triggers a build. Invalidate its manifest too
    // so the native resolver actually revisits the corresponding import.
    if (!inputs.size) return;
    const changed = [...(compiler.modifiedFiles ?? []), ...(compiler.removedFiles ?? [])];
    if (!changed.length) return;
    const modified = new Set(compiler.modifiedFiles);
    for (const [manifest, paths] of inputs) {
      if (changed.some((path) => paths.has(path))) modified.add(manifest);
    }
    compiler.modifiedFiles = modified;
  });

  // This is the category-aware hook before module creation. Run after project
  // externals, leaving bundling to Rspack. getResolve inherits the exact
  // byDependency settings for the request, including project aliases.
  const existing = compiler.options.externals ?? [];
  compiler.options.externals = [
    ...(Array.isArray(existing) ? existing : [existing]),
    ({ request, context, contextInfo, dependencyType, getResolve }) => {
      const issuer = contextInfo?.issuer;
      const binding = workerExternal(request, issuer);
      if (binding) return binding;
      if (!request || !sources.has(request) || !issuer || !context || !getResolve) return;
      if (dependencyType !== 'esm' && dependencyType !== 'commonjs') return;
      // Return synchronously for unrelated edges. Only candidate requests
      // need a promise for Rspack's category-specific lookup.
      return new Promise<string | null | false>((done) => {
        getResolve()(context, request, (error, result, resource) => {
          if (error) return done(null);
          if (result === false || resource?.query || resource?.fragment) return done(false);
          done(resource?.path ?? result ?? null);
        });
      }).then((original) => {
        if (original === false) return;
        const kind = dependencyType === 'commonjs' ? 'require' : 'import';
        const dir = join(context, directory(dependencyType, request));
        const filename = join(dir, 'package.json');
        const paths = new Set<string>();
        inputs.set(filename, paths);
        const target = resolver.resolve(request, issuer, original, kind, {
          fileDependencies: paths,
          missingDependencies: paths,
        });
        if (!target) return;
        // writeModule emits a watch event. Avoid re-triggering the same build.
        if (current.get(dir) !== target) {
          const main = relative(dir, target).split(sep).join('/');
          const { mainFields, byDependency } = compiler.options.resolve;
          const fields = [
            'main',
            ...(mainFields ?? []),
            ...(byDependency?.[dependencyType]?.mainFields ?? []),
          ];
          const manifest = Object.fromEntries(
            fields.filter((key) => key !== '...').map((key) => [key, main]),
          );
          virtual.writeModule(filename, JSON.stringify(manifest));
          current.set(dir, target);
        }
        // Record the enabled categories, never the order of concurrent hooks.
        const id = key(issuer, contextInfo.issuerLayer, request);
        const previous = routes.get(id);
        routes.set(id, previous && previous !== dependencyType ? 'both' : dependencyType);
      });
    },
  ];
  if (options.mode === 'audit') return;
  compiler.hooks.normalModuleFactory.tap(name, (factory) => {
    routes.clear();
    factory.hooks.resolve.tap(name, (data) => {
      if (!routes.size || !sources.has(data.request)) return;
      const { issuer, issuerLayer } = data.contextInfo;
      const route = routes.get(key(issuer, issuerLayer, data.request));
      if (route) data.request = privateId(data.request) + route;
    });
  });
}
