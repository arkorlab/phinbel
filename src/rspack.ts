import { statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';

import type { Compiler, Module, NormalModuleFactory, ResolveData } from '@rspack/core';

import { createResolver, type Finding, type Options } from './core.js';
import { requestFilter, requestNames, xzAlias } from './filters.js';
import { warnFinding } from './findings.js';
import { getRegistry, getSourceRules } from './registry.js';
import { workerExternal } from './runtime-bindings.js';
import { moduleExportsProxy } from './source-rules.js';
import { compilerRuntime } from './webpack.js';

type Category = 'esm' | 'commonjs';
type Runtime = ReturnType<typeof compilerRuntime>;
type Targets = ReturnType<typeof virtualTargets>;
const name = 'phinbel';
const prefix = '\0phinbel/';

// Rule-level resolve settings aren't visible to a standalone resolver.
// Rsbuild's CSS rules apply preferRelative to styles, not JS issuers.
function customResolution(rules: Compiler['options']['module']['rules']): boolean {
  return rules.some((rule) => {
    if (!rule || typeof rule !== 'object') return false;
    if (rule.test instanceof RegExp && rule.test.source === '\\.css$') return false;
    const { resolve, oneOf, rules } = rule;
    if (
      resolve &&
      Object.keys(resolve).some((key) => key !== 'fullySpecified' || resolve.fullySpecified)
    )
      return true;
    return (oneOf && customResolution(oneOf)) || (rules && customResolution(rules));
  });
}

// A single request can produce findings from both probes. Count actual
// lookups separately, including modules that share an issuer path.
interface PendingWarning {
  remaining: number;
  findings: Map<string, Finding>;
}
type Warnings = Map<string, Map<string, PendingWarning>>;

// Rspack exposes a lazy module collection; leave it untouched on misses.
function reportWarnings(modules: Iterable<Module>, warnings: Warnings) {
  if (!warnings.size) return;
  for (const mod of modules) {
    const issuer = mod.nameForCondition();
    if (!issuer) continue;
    const requests = warnings.get(issuer);
    if (!requests) continue;
    // Rspack groups dependencies from the same module, e.g. an ESM
    // import and its specifiers share one resolution.
    const seen = new Set<string>();
    const visit = (block: Pick<Module, 'dependencies' | 'blocks'>) => {
      for (const { request, category } of block.dependencies) {
        if (!request) continue;
        const pending = requests.get(request);
        if (!pending) continue;
        const id = key(issuer, category, request);
        if (seen.has(id)) continue;
        seen.add(id);
        const finding = pending.findings.get(category);
        if (finding) {
          pending.findings.delete(category);
          warnFinding(finding);
        }
        pending.remaining--;
        if (!pending.remaining || !pending.findings.size) requests.delete(request);
        if (!requests.size) return;
      }
      for (const child of block.blocks) visit(child);
    };
    visit(mod);
    if (!requests.size) warnings.delete(issuer);
    if (!warnings.size) break;
  }
}

const key = (issuer: string, scope: string | null | undefined, request: string) =>
  JSON.stringify([issuer, scope, request]);

// Both resolution paths share the live per-issuer targets and watch inputs.
function virtualTargets(compiler: Compiler, sources: Set<string>, audit: boolean) {
  // The native alias table is frozen on the first build. Point it to
  // virtual package directories so each live lookup can select a new file
  // before Rspack applies its loader and parser rules.
  const virtual = new compiler.rspack.experiments.VirtualModulesPlugin({});
  const current = new Map<string, string>();
  // Alias paths resolve from the issuer. A nested dependency can select a
  // different installed copy of the same package for the same category.
  const directory = (category: Category, source: string) =>
    './.phinbel/' + encodeURIComponent(source) + '/' + category;
  if (!audit) {
    virtual.apply(compiler);
    const byDependency = (compiler.options.resolve.byDependency ??= {});
    for (const category of ['esm', 'commonjs'] as const) {
      const branch = (byDependency[category] ??= {});
      const fields = branch.mainFields ?? compiler.options.resolve.mainFields;
      // Even with mainFields disabled, only our private manifests should
      // opt into directory entry resolution.
      if (fields?.length === 0) branch.mainFields = ['\0phinbel/entry'];
      const alias = { ...branch.alias };
      // Route both categories through the same exact entries. Strip the
      // other category's prefix so an ignored or qualified edge keeps its
      // original lookup even when its sibling was redirected.
      alias[prefix + 'both'] = prefix + category;
      alias[prefix + (category === 'esm' ? 'commonjs' : 'esm')] = '';
      for (const source of sources)
        alias[prefix + category + '/' + source + '$'] = directory(category, source);
      branch.alias = alias;
    }
  }

  // A private manifest hides the other candidates from Rspack. Keep their
  // paths across incremental builds that reuse this resolution entirely.
  const inputs = new Map<string, { paths: Set<string>; resource: string }>();
  compiler.hooks.afterCompile.tap(name, (compilation) => {
    for (const { paths } of inputs.values()) {
      for (const path of paths) {
        const stat = statSync(path, { throwIfNoEntry: false });
        if (!stat) compilation.missingDependencies.add(path);
        else if (stat.isFile()) compilation.fileDependencies.add(path);
      }
    }
  });
  compiler.hooks.watchRun.tap(name, () => {
    // Invalidate the resource the resolver actually used. When a fallback
    // was absent, no importer depends on the virtual manifest yet.
    if (!inputs.size) return;
    const changed = [...(compiler.modifiedFiles ?? []), ...(compiler.removedFiles ?? [])];
    if (!changed.length) return;
    const modified = new Set(compiler.modifiedFiles);
    for (const { resource, paths } of inputs.values()) {
      if (changed.some((path) => paths.has(path))) modified.add(resource);
    }
    compiler.modifiedFiles = modified;
  });

  function redirect(
    category: Category,
    request: string,
    context: string,
    issuer: string,
    original: string | null,
    decide: Runtime['resolve'],
  ) {
    const kind = category === 'commonjs' ? 'require' : 'import';
    const dir = join(context, directory(category, request));
    const filename = join(dir, 'package.json');
    const paths = new Set<string>();
    const target = decide(request, issuer, original, kind, {
      fileDependencies: paths,
      missingDependencies: paths,
      requireModuleExports(file) {
        const proxy = join(dir, 'require.cjs');
        if (current.get(proxy) !== file) {
          virtual.writeModule(proxy, moduleExportsProxy(file.replaceAll('#', '\0#')));
          current.set(proxy, file);
        }
        return proxy;
      },
    });
    if (paths.size)
      inputs.set(filename, { paths, resource: !target && original ? original : filename });
    else inputs.delete(filename);
    if (!target) return false;
    // writeModule emits a watch event. Avoid re-triggering the same build.
    if (current.get(dir) !== target) {
      const main = relative(dir, target).split(sep).join('/');
      const { mainFields, byDependency } = compiler.options.resolve;
      const fields = [
        'main',
        ...(mainFields ?? []),
        ...(byDependency?.[category]?.mainFields ?? []),
      ];
      const manifest = Object.fromEntries(
        fields.filter((key) => key !== '...').map((key) => [key, main]),
      );
      virtual.writeModule(filename, JSON.stringify(manifest));
      current.set(dir, target);
    }
    return true;
  }

  function bind(context: string, request: string, binding: string) {
    // Rspack's externals use the original name. Bind just the generated
    // facade's internal request through a private virtual CommonJS file.
    const file = './.phinbel/' + encodeURIComponent(request) + '.cjs';
    const path = join(context, file);
    if (!current.has(path)) {
      virtual.writeModule(path, 'module.exports = ' + binding);
      current.set(path, binding);
    }
    return file;
  }
  return { redirect, bind };
}

// In ordinary Worker builds keep unrelated requests entirely in Rspack.
// Ignore the afterResolve call: loader and parser selection would be too late.
function filterRequests(
  compiler: Compiler,
  options: Options,
  sources: Set<string>,
  runtime: Runtime,
  targets: Targets,
) {
  const { byDependency } = compiler.options.resolve;
  for (const [kind, branch] of Object.entries(byDependency ?? {})) {
    if (kind === 'esm' || kind === 'commonjs') {
      branch.alias = { ...branch.alias, [prefix + 'only-' + kind]: prefix + kind };
      continue;
    }
    // URLs, workers, CSS, etc. retain their native resolution.
    const fallback = { ...branch.fallback };
    for (const route of ['esm', 'commonjs', 'both', 'only-esm', 'only-commonjs'])
      fallback[prefix + route] = '';
    branch.fallback = fallback;
  }
  const warnings: Warnings = new Map();
  const filter = requestFilter(sources, true);
  let late = false;

  // NormalModuleReplacementPlugin runs before JS factory hooks. If the
  // project uses them, switch to resolve so it sees the original request.
  function deferToResolve(factory: NormalModuleFactory) {
    if (late) return;
    late = true;
    factory.hooks.resolve.tap(name, (data) => {
      if (filter.test(data.request)) replace(data);
    });
  }

  function onFactory(factory: NormalModuleFactory) {
    late = false;
    const { resolve } = factory.hooks;
    if (resolve.isUsed()) return deferToResolve(factory);
    // Install our tap just before the first project tap is inserted.
    // Tapable then orders both by stage and before. Registration
    // interceptors run at setup and add no per-request callback.
    resolve.intercept({
      register(tap) {
        deferToResolve(factory);
        return tap;
      },
    });
  }

  compiler.hooks.compilation.tap(
    { name, stage: Infinity },
    (compilation, { normalModuleFactory: factory }) => {
      warnings.clear();
      // Optional dependencies can fail normally after a sibling import
      // was redirected. Show the user's original specifier in diagnostics.
      compilation.hooks.statsFactory.tap(name, (stats) => {
        for (const kind of ['warning', 'error']) {
          stats.hooks.extract.for(kind).tap({ name, stage: Infinity }, (result) => {
            if (result.message?.includes(prefix))
              result.message = result.message
                .replaceAll(/\0phinbel\/[\w-]+\//g, '')
                .replaceAll(/ for matched aliased key '\0phinbel\/[\w-]+'/g, '');
          });
        }
      });
      compilation.hooks.finishModules.tap(name, (modules) => reportWarnings(modules, warnings));
      const { beforeResolve, factorize, resolve } = factory.hooks;
      if (
        beforeResolve.isUsed() ||
        factorize.isUsed() ||
        resolve.interceptors.some((interceptor) => interceptor.call)
      )
        deferToResolve(factory);
    },
  );
  new compiler.rspack.NormalModuleReplacementPlugin(filter, (data) => {
    if (!late && !data.createData) replace(data);
  }).apply(compiler);

  // NormalModuleReplacementPlugin lacks the dependency type. Probe both
  // branches on an exact match; let Rspack select one with byDependency.
  function probe(category: Category) {
    const resolver = compiler.resolverFactory.get('normal', { dependencyType: category });
    const { resolve: decide } = createResolver(
      {
        ...options,
        onFinding(f) {
          if (f.action !== 'unsupported') return;
          const requests = warnings.get(f.importer) ?? new Map<string, PendingWarning>();
          const pending = requests.get(f.source) ?? { remaining: 0, findings: new Map() };
          pending.findings.set(category, f);
          requests.set(f.source, pending);
          warnings.set(f.importer, requests);
        },
      },
      runtime.settings(),
    );
    return (request: string, context: string, issuer: string) => {
      let original: string | null | false;
      try {
        original = resolver.resolveSync({}, context, request);
      } catch {
        original = null;
      }
      // resolveSync returns Rspack's escaped resource string, including
      // any resource query and fragment. Literal hashes use U+200B.
      if (original === false || (original && /[?]|(?<!\u200b)#/.test(original))) return false;
      if (original) original = original.replaceAll('\u200b#', '#');
      if (targets.redirect(category, request, context, issuer, original, decide)) return true;
      // Distinguish a failed lookup from a successful but unchanged one.
      return original === null ? null : false;
    };
  }
  let esm: ReturnType<typeof probe> | undefined;
  let cjs: typeof esm;
  function replace(data: ResolveData) {
    const { issuer } = data.contextInfo;
    const { request, context } = data;
    if (!issuer) return;
    const binding = workerExternal(request, issuer);
    if (binding) {
      data.request = targets.bind(context, request, binding);
      return;
    }
    if (!sources.has(request) || xzAlias(options, request, compiler.options.resolve.alias)) return;
    const imported = (esm ??= probe('esm'))(request, context, issuer);
    const required = (cjs ??= probe('commonjs'))(request, context, issuer);
    const pending = warnings.get(issuer)?.get(request);
    if (pending) pending.remaining++;
    if (!imported && !required) return;
    // If the other format is missing, leave it unaliased. A failing
    // alias turns even an optional require inside try/catch into an error.
    let route = imported && required ? 'both' : imported ? 'esm' : 'commonjs';
    if (imported === null || required === null) route = 'only-' + route;
    data.request = prefix + route + '/' + request;
  }

  return onFactory;
}

// Rspack 2 omits dependencyType from normalModuleFactory.resolve. Only its
// native resolver can distinguish two edges for the same (issuer, request).
// Give it aliases for private requests so probes, other plugins and
// unrelated subpaths still see the original.
export function applyRspack(compiler: Compiler, options: Options) {
  const registry = getRegistry(options.registry);
  const runtime = compilerRuntime(options, compiler, registry);
  const { loader, resolve } = runtime;
  if (loader) compiler.options.module.rules.unshift(loader);
  // Also resolve source packages whose root can be missing or whose
  // explicit CommonJS export needs a proxy for require().
  const sources = requestNames(
    options,
    registry,
    getSourceRules(registry).filter(
      (rule) => rule.name === 'node-liblzma' || rule.requireModuleExports,
    ),
  );
  if (!sources.size) return;

  const routes = new Map<string, Category | 'both'>();
  const customCategories = compiler.options.resolve.byDependency !== undefined;
  const targets = virtualTargets(compiler, sources, options.mode === 'audit');

  // Wait for project plugins and Rspack's target defaults. Install just
  // one resolution path before Rspack compiles the externals list.
  const initial = compiler.options.externals;
  compiler.options.externals ??= [];
  let setupFilter: ReturnType<typeof filterRequests> | undefined;
  compiler.hooks.afterEnvironment.tap({ name, stage: Infinity }, () => {
    const { externalsPresets: preset, externals, resolve: host } = compiler.options;
    const project = Array.isArray(externals) ? externals : externals ? [externals] : [];
    // A callback, strict mode and overrides require a decision on the
    // actual edge. Likewise, leave project externals and custom resolution
    // in control of the original request.
    if (
      (!options.mode || options.mode === 'safe') &&
      !options.onFinding &&
      !options.registry &&
      !Object.keys(options.overrides ?? {}).length &&
      !project.length &&
      !compiler.options.plugins.some(
        (plugin) => plugin instanceof compiler.rspack.ExternalsPlugin,
      ) &&
      !preset.node &&
      !preset.electron &&
      !preset.nwjs &&
      !host.pnp &&
      !customCategories &&
      compiler.hooks.normalModuleFactory.taps.length === 1 &&
      !customResolution(compiler.options.module.rules)
    ) {
      if (initial === undefined) compiler.options.externals = undefined;
      setupFilter = filterRequests(compiler, options, sources, runtime, targets);
      return;
    }

    // This is the category-aware hook before module creation. Run after project
    // externals, leaving bundling to Rspack. getResolve inherits the exact
    // byDependency settings for the request, including project aliases.
    compiler.options.externals = [
      ...project,
      ({ request, context, contextInfo, dependencyType, getResolve }) => {
        const issuer = contextInfo?.issuer;
        const binding = workerExternal(request, issuer);
        if (binding) return 'var ' + binding;
        if (!request || !sources.has(request) || !issuer || !context || !getResolve) return;
        if (dependencyType !== 'esm' && dependencyType !== 'commonjs') return;
        const aliases = compiler.options.resolve;
        if (
          xzAlias(options, request, aliases.alias) ||
          xzAlias(options, request, aliases.byDependency?.[dependencyType]?.alias)
        )
          return;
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
          if (!targets.redirect(dependencyType, request, context, issuer, original, resolve))
            return;
          // Record the enabled categories, never the order of concurrent hooks.
          const id = key(issuer, contextInfo.issuerLayer, request);
          const previous = routes.get(id);
          routes.set(id, previous && previous !== dependencyType ? 'both' : dependencyType);
        });
      },
    ];
  });
  if (options.mode === 'audit') return;
  compiler.hooks.normalModuleFactory.tap(name, (factory) => {
    if (setupFilter) return setupFilter(factory);
    routes.clear();
    factory.hooks.resolve.tap(name, (data) => {
      if (!routes.size || !sources.has(data.request)) return;
      const { issuer, issuerLayer } = data.contextInfo;
      const route = routes.get(key(issuer, issuerLayer, data.request));
      if (route) data.request = prefix + route + '/' + data.request;
    });
  });
}
