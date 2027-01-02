import { fileURLToPath } from 'node:url';

import type enhancedResolve from 'enhanced-resolve';
import type { UnpluginOptions } from 'unplugin';

import { createResolver, type Options } from './core.js';
import { requestNames, transformFilter, xzAlias } from './filters.js';
import { getRegistry } from './registry.js';
import { workerExternal } from './runtime-bindings.js';
import { workerTarget } from './wrangler.js';

type Resolve = ReturnType<typeof createResolver>['resolve'];

export function compilerRuntime(
  options: Options,
  compiler: { context: string; options: { resolve: { conditionNames?: readonly string[] } } },
  registry: ReturnType<typeof getRegistry>,
) {
  // The compiler expands resolve defaults after plugin setup and may replace
  // conditionNames. Capture the configured target before deferring file I/O.
  const workerd = compiler.options.resolve.conditionNames?.includes('workerd');
  const infer = options.nodeCompat === undefined && workerd;
  // Both the resolver and the source loader need the same Worker settings.
  // Avoid reading project metadata until one of them actually matches.
  let runtime: ReturnType<typeof initialize> | undefined;
  function initialize() {
    const detected =
      options.nodeCompat !== false && workerd ? workerTarget(compiler.context) : undefined;
    // Keep explicit dependency support settings, but do not bind native
    // facades via process.getBuiltinModule on a v1 Worker.
    const target = infer ? detected : undefined;
    const allowNative =
      target || detected?.nodeCompat ? detected?.globalBuffer === true : undefined;
    return { target, allowNative };
  }
  const settings = () => (runtime ??= initialize());
  let resolver: ReturnType<typeof createResolver> | undefined;
  const resolve: Resolve = (...args) =>
    (resolver ??= createResolver(options, settings())).resolve(...args);
  const test = transformFilter(options, registry);
  return {
    resolve,
    settings,
    get allowNative() {
      return options.nodeCompat === false ? false : settings().allowNative;
    },
    loader: test && {
      test,
      resourceQuery: /^$/,
      resourceFragment: /^$/,
      enforce: 'pre' as const,
      loader: fileURLToPath(new URL('./source-loader.cjs', import.meta.url)),
      options: infer
        ? {
            ...options,
            get nodeCompat() {
              return settings().target?.globalBuffer;
            },
          }
        : options,
    },
  };
}

interface ModuleRequest {
  request: string;
  dependencyType?: string;
  dependencies?: readonly { type?: string }[];
  context: string;
  contextInfo: { issuer?: string; issuerLayer?: string | null };
  cacheable?: boolean;
}

interface HostResolver {
  options?: { alias?: unknown };
  resolve(
    contextInfo: object,
    context: string,
    request: string,
    dependencies: object,
    callback: (
      error: Error | null,
      result?: string | false,
      resource?: { path?: string | false; query?: string; fragment?: string },
    ) => void,
  ): void;
}

export function webpackHooks(
  options: Options,
  skipEntry?: (file: string) => boolean,
  skipLayer?: (layer: string | null | undefined) => boolean,
) {
  const name = 'phinbel';
  // Probe with the host's resolver, then change the request *before* module
  // rules run. The replacement may require a different parser or loader.
  async function redirect(
    resolve: Resolve,
    data: ModuleRequest,
    host: HostResolver,
    dependencies: enhancedResolve.ResolveContext,
  ) {
    const { request, contextInfo, context } = data;
    const importer = contextInfo.issuer;
    if (!importer || xzAlias(options, request, host.options?.alias)) return;
    const original = await new Promise<string | null | false>((done) => {
      host.resolve(contextInfo, context, request, dependencies, (error, result, resource) => {
        // The serialized result escapes literal hashes. Only the resource path
        // is a filesystem path. Leave ignored and qualified imports to the host.
        if (error) return done(null);
        if (result === false || resource?.query || resource?.fragment) return done(false);
        done(resource?.path ?? result ?? null);
      });
    });
    if (original === false || (original && skipEntry?.(original))) return;
    // Next's webpack classifies module.exports = require(...) as "unknown".
    // Only the dependency itself identifies this specific CommonJS request.
    const kind =
      data.dependencyType === 'commonjs' ||
      (data.dependencyType === 'unknown' && data.dependencies?.[0]?.type === 'cjs export require')
        ? 'require'
        : data.dependencyType === 'esm'
          ? 'import'
          : undefined;
    const target = resolve(request, importer, original, kind, dependencies);
    if (!target) return;
    // webpack's unsafe module cache can bypass the replacement lookup even
    // when an export condition changes in the watched package manifest.
    data.cacheable = false;
    // Only webpack's request syntax needs to escape literal hashes.
    data.request = target.replaceAll('#', '\0#');
  }

  return {
    name,
    webpack(compiler) {
      const registry = getRegistry(options.registry);
      const names = requestNames(options, registry);
      if (!names.size) return;
      const runtime = compilerRuntime(options, compiler, registry);
      const { loader } = runtime;
      if (loader)
        compiler.options.module.rules.unshift({
          ...loader,
          ...(skipEntry && { exclude: skipEntry }),
          ...(skipLayer && { issuerLayer: (layer: string) => !skipLayer(layer) }),
        });
      compiler.hooks.normalModuleFactory.tap(name, (factory) => {
        factory.hooks.resolve.tapAsync(name, (data, done) => {
          // Project externals have already run. Handle the native facades
          // here without a second asynchronous hook on every request.
          const binding = workerExternal(data.request, data.contextInfo.issuer);
          if (binding && options.mode !== 'audit' && runtime.allowNative !== false)
            return done(null, new compiler.webpack.ExternalModule(binding, 'var', data.request));
          if (!names.has(data.request) || skipLayer?.(data.contextInfo.issuerLayer)) return done();
          const host = factory.getResolver('normal', {
            ...data.resolveOptions,
            dependencyType: data.dependencyType,
          });
          redirect(runtime.resolve, data, host, {
            fileDependencies: data.fileDependencies,
            missingDependencies: data.missingDependencies,
            contextDependencies: data.contextDependencies,
          }).then(() => done(), done);
        });
      });
    },
  } satisfies UnpluginOptions;
}
