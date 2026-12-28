import { join, relative, sep } from 'node:path';

import type { Compiler } from '@rspack/core';

import { createResolver, type Options } from './core.js';

type Resolver = ReturnType<typeof createResolver>;
type Category = 'esm' | 'commonjs';
const name = 'phinbel';
const privateId = (source: string) => '\0phinbel/' + source + '/';

// Rspack 2 omits dependencyType from normalModuleFactory.resolve. Only its
// native resolver can distinguish two edges for the same (issuer, request).
// Give it exact aliases for a private request, not for the public package name,
// so probes, other plugins and unrelated subpaths still see the original.
function installOverrides(
  compiler: Compiler,
  resolver: Resolver,
  options: Options,
  sources: Set<string>,
) {
  const routes = new Map<string, Category | 'both'>();
  // The native alias table is frozen on the first build. Point it to
  // virtual package directories so each live lookup can select a new file
  // before Rspack applies its loader and parser rules.
  const virtual = new compiler.rspack.experiments.VirtualModulesPlugin({});
  const current = new Map<string, string>();
  const directory = (category: Category, source: string) =>
    join(compiler.context, '.phinbel', encodeURIComponent(source), category);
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

  // This is the category-aware hook before module creation. Run after project
  // externals, leaving bundling to Rspack. getResolve inherits the exact
  // byDependency settings for the request, including project aliases.
  const existing = compiler.options.externals ?? [];
  compiler.options.externals = [
    ...(Array.isArray(existing) ? existing : [existing]),
    async ({ request, context, contextInfo, dependencyType, getResolve }) => {
      const issuer = contextInfo?.issuer;
      if (!request || !sources.has(request) || !issuer || !context || !getResolve) return;
      if (dependencyType !== 'esm' && dependencyType !== 'commonjs') return;
      const original = await new Promise<string | null | false>((done) => {
        getResolve()(context, request, (error, result, resource) => {
          if (error) return done(null);
          if (result === false || resource?.query || resource?.fragment) return done(false);
          done(resource?.path ?? result ?? null);
        });
      });
      if (original === false) return;
      const kind = dependencyType === 'commonjs' ? 'require' : 'import';
      const target = resolver.resolve(request, issuer, original, kind);
      if (!target) return;
      const dir = directory(dependencyType, request);
      // writeModule emits a watch event. Avoid re-triggering the same build.
      if (current.get(dir) !== target) {
        const main = relative(dir, target.replaceAll('\0#', '#')).split(sep).join('/');
        const { mainFields, byDependency } = compiler.options.resolve;
        const fields = [
          'main',
          ...(mainFields ?? []),
          ...(byDependency?.[dependencyType]?.mainFields ?? []),
        ];
        const manifest = Object.fromEntries(
          fields.filter((key) => key !== '...').map((key) => [key, main]),
        );
        virtual.writeModule(join(dir, 'package.json'), JSON.stringify(manifest));
        current.set(dir, target);
      }
      // Record the enabled categories, never the order of concurrent hooks.
      const id = key(issuer, contextInfo.issuerLayer, request);
      const previous = routes.get(id);
      routes.set(id, previous && previous !== dependencyType ? 'both' : dependencyType);
    },
  ];
  compiler.hooks.normalModuleFactory.tap(name, (factory) => {
    routes.clear();
    factory.hooks.resolve.tap(name, (data) => {
      if (!sources.has(data.request)) return;
      const { issuer, issuerLayer } = data.contextInfo;
      const route = routes.get(key(issuer, issuerLayer, data.request));
      if (route) data.request = privateId(data.request) + route;
    });
  });
}

export function applyRspack(compiler: Compiler, resolver: Resolver, options: Options) {
  const sources = new Set(Object.keys(options.overrides ?? {}).filter(resolver.has));
  if (sources.size) installOverrides(compiler, resolver, options, sources);
  compiler.hooks.normalModuleFactory.tap(name, (factory) => {
    // Automatic rules switch only between sibling CommonJS files. Match the
    // file Rspack actually selected, keeping per-category aliases intact.
    factory.hooks.afterResolve.tap(name, ({ request, contextInfo, createData }) => {
      const importer = contextInfo.issuer;
      if (!importer || !createData || sources.has(request) || !resolver.has(request)) return;
      const file = createData.resource.replaceAll('\u200b#', '#');
      const target = resolver.resolve(request, importer, file);
      if (!target) return;
      const resource = target.replaceAll('#', '\u200b#');
      // Retain any inline loader prefixes on both requests.
      const redirect = (value: string) => value.slice(0, -createData.resource.length) + resource;
      createData.request = redirect(createData.request);
      createData.userRequest = redirect(createData.userRequest);
      createData.resource = resource;
    });
  });
}
