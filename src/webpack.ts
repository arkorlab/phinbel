import type { UnpluginOptions } from 'unplugin';

import type { createResolver } from './core.js';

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

export function webpackHooks(
  resolver: ReturnType<typeof createResolver>,
  skipEntry?: (file: string) => boolean,
): UnpluginOptions {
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
    if (original === false || (original && skipEntry?.(original))) return;
    const kind =
      data.dependencyType === 'commonjs'
        ? 'require'
        : data.dependencyType === 'esm'
          ? 'import'
          : undefined;
    const target = resolver.resolve(request, importer, original, kind);
    // Only webpack's request syntax needs to escape literal hashes.
    if (target) data.request = target.replaceAll('#', '\0#');
  }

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
  };
}
