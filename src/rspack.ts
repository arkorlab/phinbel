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
  if (options.mode !== 'audit') {
    // Alias setup runs before any importer exists. Only report real edges.
    const targets = createResolver({
      root: options.root,
      overrides: options.overrides,
      onFinding() {},
    });
    const byDependency = (compiler.options.resolve.byDependency ??= {});
    for (const category of ['esm', 'commonjs'] as const) {
      const branch = (byDependency[category] ??= {});
      const alias = { ...branch.alias };
      for (const source of sources) {
        const id = privateId(source);
        // An ignored or query-qualified edge keeps its original lookup, even
        // if the other category is redirected in the very same source file.
        alias[id + (category === 'esm' ? 'commonjs$' : 'esm$')] = source;
        try {
          const kind = category === 'commonjs' ? 'require' : 'import';
          const target = targets.resolve(source, '', null, kind);
          if (target) {
            alias[id + category + '$'] = target;
            alias[id + 'both$'] = target;
          }
        } catch {
          // Unused export conditions can be absent. The live probe below
          // reports an error if a caller actually needs the missing branch.
        }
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
      if (!resolver.resolve(request, issuer, original, kind)) return;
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
