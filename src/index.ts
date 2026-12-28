import { dirname } from 'node:path'
import { createUnplugin } from 'unplugin'
import { createResolver, type Options } from './core.js'

export { createResolver, rules, validateOptions, type Finding, type Options } from './core.js'

interface ResolvedModule {
  request: string
  contextInfo: { issuer?: string }
  createData?: { resource?: string; request?: string; userRequest?: string; context?: string }
}

// Rollup-compatible hosts expose this.resolve; unplugin's common context does not.
interface RollupContext {
  resolve: (
    source: string,
    importer: string,
    options: object,
  ) => Promise<{ id: string; external?: unknown } | null>
}

export const phinbel = createUnplugin<Options | undefined, false>((options = {}, meta) => {
  const resolver = createResolver(options)
  const name = 'phinbel'

  // Work on the resolved file to preserve each host's aliases, package exports
  // and the exact version selected for this importer.
  function afterResolve(data: ResolvedModule) {
    const importer = data.contextInfo.issuer
    const file = data.createData
    if (!importer || !file?.resource || !resolver.has(data.request)) return
    const original = file.resource
    const target = resolver.resolve(data.request, importer, original)
    if (!target) return
    file.resource = target
    file.context = dirname(target)
    for (const key of ['request', 'userRequest'] as const) {
      const request = file[key]
      if (request?.endsWith(original)) file[key] = request.slice(0, -original.length) + target
    }
  }

  if (meta.framework === 'webpack' || meta.framework === 'rspack' || meta.framework === 'rsbuild') {
    return {
      name,
      webpack(compiler) {
        compiler.hooks.normalModuleFactory.tap(name, (factory) => {
          factory.hooks.afterResolve.tap(name, afterResolve)
        })
      },
      rspack(compiler) {
        compiler.hooks.normalModuleFactory.tap(name, (factory) => {
          factory.hooks.afterResolve.tap(name, afterResolve)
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
      return resolver.resolve(source, importer, original.id)
    },
  }
})

export default phinbel
