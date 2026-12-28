import { createUnplugin } from 'unplugin';

import { createResolver, type Options } from './core.js';

export { createResolver, rules, validateOptions, type Finding, type Options } from './core.js';

interface ModuleRequest {
  request: string;
  dependencyType?: string;
  context: string;
  contextInfo: { issuer?: string };
}

interface HostResolver {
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

export const phinbel = createUnplugin<Options | undefined, false>((options = {}, meta) => {
  const resolver = createResolver(options);
  const name = 'phinbel';

  // Probe with the host's resolver, then change the request *before* module
  // rules run. The replacement may require a different parser or loader.
  async function redirect(data: ModuleRequest, host: HostResolver, dependencies: object) {
    const { request, contextInfo, context } = data;
    const importer = contextInfo.issuer;
    if (!importer || !resolver.has(request)) return;
    const original = await new Promise<string | null | false>((done) => {
      host.resolve(contextInfo, context, request, dependencies, (error, result, resource) => {
        // The serialized result escapes literal hashes. Only the resource path
        // is a filesystem path. Leave ignored and qualified imports to the host.
        if (error) return done(null);
        if (result === false || resource?.query || resource?.fragment) return done(false);
        done(resource?.path ?? result ?? null);
      });
    });
    if (original === false) return;
    const kind =
      data.dependencyType === 'commonjs'
        ? 'require'
        : data.dependencyType === 'esm'
          ? 'import'
          : undefined;
    const target = resolver.resolve(request, importer, original, kind);
    if (target) {
      // Both request parsers accept NUL escapes, even though Rspack serializes
      // resolver results with a zero-width space. enhanced-resolve already
      // encodes explicit overrides and preserves their query and fragment.
      const encoded = options.overrides && Object.hasOwn(options.overrides, request);
      data.request = encoded ? target : target.replaceAll('#', '\0#');
    }
  }

  if (meta.framework === 'webpack' || meta.framework === 'rspack' || meta.framework === 'rsbuild') {
    return {
      name,
      webpack(compiler) {
        compiler.hooks.normalModuleFactory.tap(name, (factory) => {
          factory.hooks.resolve.tapPromise(name, async (data) => {
            if (!resolver.has(data.request)) return;
            const host = factory.getResolver('normal', {
              ...data.resolveOptions,
              dependencyType: data.dependencyType,
            });
            await redirect(data, host, {
              fileDependencies: data.fileDependencies,
              missingDependencies: data.missingDependencies,
              contextDependencies: data.contextDependencies,
            });
          });
        });
      },
      rspack(compiler) {
        compiler.hooks.normalModuleFactory.tap(name, (factory) => {
          factory.hooks.resolve.tapPromise(name, async (data) => {
            if (resolver.has(data.request)) {
              await redirect(data, factory.getResolver('normal', {}), {});
            }
          });
        });
      },
    };
  }

  if (meta.framework === 'esbuild') {
    return {
      name,
      esbuild: {
        setup(build) {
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
            const target = resolver.resolve(
              args.path,
              args.importer,
              original.errors.length ? null : original.path,
              kind,
            );
            if (target) return { path: target };
          });
        },
      },
    };
  }

  return {
    name,
    enforce: 'pre',
    vite: {
      apply: 'build',
      applyToEnvironment(env) {
        return (
          env.config.consumer === 'server' && (options.environments?.includes(env.name) ?? true)
        );
      },
    },
    async resolveId(source, importer, context) {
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
