import { createUnplugin } from 'unplugin'
import { createResolver, type Options } from './core.js'

export { createResolver, rules, validateOptions, type Finding, type Options } from './core.js'

interface ModuleRequest {
  request: string
  context: string
  contextInfo: { issuer?: string }
}

interface HostResolver {
  resolve(
    contextInfo: object,
    context: string,
    request: string,
    dependencies: object,
    callback: (error: Error | null, result?: string | false) => void,
  ): void
}

// Rollup-compatible hosts expose this.resolve; unplugin's common context does not.
interface RollupContext {
  resolve: (
    source: string,
    importer: string,
    options: object,
  ) => Promise<{
    id: string
    external?: unknown
    meta?: { commonjs?: { resolved?: { id?: string } } }
  } | null>
}

export const phinbel = createUnplugin<Options | undefined, false>((options = {}, meta) => {
  const resolver = createResolver(options)
  const name = 'phinbel'

  // Probe with the host's resolver, then change the request *before* module
  // rules run. The replacement may require a different parser or loader.
  async function redirect(data: ModuleRequest, host: HostResolver, dependencies: object) {
    const { request, contextInfo, context } = data
    const importer = contextInfo.issuer
    if (!importer || !resolver.has(request)) return
    const original = await new Promise<string | undefined>((done) => {
      host.resolve(contextInfo, context, request, dependencies, (error, path) => {
        // Let the normal resolution pipeline handle missing and ignored modules.
        done((!error && path) || undefined)
      })
    })
    if (original) {
      const target = resolver.resolve(request, importer, original)
      if (target) data.request = target
    }
  }

  if (meta.framework === 'webpack' || meta.framework === 'rspack' || meta.framework === 'rsbuild') {
    return {
      name,
      webpack(compiler) {
        compiler.hooks.normalModuleFactory.tap(name, (factory) => {
          factory.hooks.resolve.tapPromise(name, async (data) => {
            if (!resolver.has(data.request)) return
            const host = factory.getResolver('normal', {
              ...data.resolveOptions,
              dependencyType: data.dependencyType,
            })
            await redirect(data, host, {
              fileDependencies: data.fileDependencies,
              missingDependencies: data.missingDependencies,
              contextDependencies: data.contextDependencies,
            })
          })
        })
      },
      rspack(compiler) {
        compiler.hooks.normalModuleFactory.tap(name, (factory) => {
          factory.hooks.resolve.tapPromise(name, async (data) => {
            if (resolver.has(data.request)) {
              await redirect(data, factory.getResolver('normal', {}), {})
            }
          })
        })
      },
    }
  }

  if (meta.framework === 'esbuild') {
    return {
      name,
      esbuild: {
        setup(build) {
          const probe = Symbol('phinbel')
          build.onResolve({ filter: /^[\w@-]/ }, async (args) => {
            if (!args.importer || args.pluginData === probe || !resolver.has(args.path)) return
            const original = await build.resolve(args.path, {
              kind: args.kind,
              resolveDir: args.resolveDir,
              importer: args.importer,
              namespace: args.namespace,
              with: args.with,
              pluginData: probe,
            })
            if (
              original.errors.length ||
              original.external ||
              original.namespace !== 'file' ||
              original.suffix
            )
              return
            const target = resolver.resolve(args.path, args.importer, original.path)
            if (target) return { path: target }
          })
        },
      },
    }
  }

  return {
    name,
    enforce: 'pre',
    vite: {
      apply: 'build',
      applyToEnvironment(env) {
        return (
          env.config.consumer === 'server' && (options.environments?.includes(env.name) ?? true)
        )
      },
    },
    async resolveId(source, importer, context) {
      if (!importer || !resolver.has(source)) return
      if (!('resolve' in this)) return resolver.resolve(source, importer)
      const host = this as unknown as RollupContext
      const original = await host.resolve(source, importer, { ...context, skipSelf: true })
      if (!original || original.external) return
      // @rollup/plugin-commonjs can return a virtual import proxy. Its
      // metadata retains the entry that was selected before wrapping.
      const file = original.meta?.commonjs?.resolved?.id ?? original.id
      return resolver.resolve(source, importer, file)
    },
  }
})

export default phinbel
