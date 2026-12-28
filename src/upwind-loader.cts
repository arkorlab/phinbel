import fs = require('node:fs')
import mod = require('node:module')
import path = require('node:path')
import url = require('node:url')
import lexer = require('es-module-lexer/js')
import core = require('./core.js')

interface LoaderContext {
  resourcePath: string
  getOptions(): { phinbel: string }
}

// Turbopack keeps the original path and package scope when running a loader.
// Match its module format, including .js entries without a syntax marker.
function forwardEntry(file: string, contents: string, request: string) {
  const commonJS = `module.exports = require(${request})\n`
  if (file.endsWith('.cjs')) return commonJS
  const [, exports, , hasSyntax] = lexer.parse(contents, file)
  if (!file.endsWith('.mjs') && !hasSyntax) {
    const manifest = mod.findPackageJSON(url.pathToFileURL(file))
    if (!manifest || JSON.parse(fs.readFileSync(manifest, 'utf8')).type !== 'module')
      return commonJS
  }
  // A wildcard also leaks synthetic CommonJS exports. Preserve explicit
  // bindings (including default), and use * only if the original did.
  const names = exports.flatMap((item) =>
    'name' in item ? [contents.slice(item.start, item.end)] : [],
  )
  const all = exports.some((item) => item.type === 'reexport-all')
  const named = names.length ? `export { ${names.join(', ')} } from ${request}\n` : ''
  if (all) return named + `export * from ${request}\n`
  return named || `import ${request}\n`
}

function loader(this: LoaderContext, contents: string): string {
  const options: unknown = JSON.parse(this.getOptions().phinbel)
  core.validateOptions(options)
  const replacement = core.createResolver(options).resolveEntry(this.resourcePath)
  if (!replacement) return contents

  // Absolute paths in JS source are server-root URLs in Turbopack. A static
  // relative request also lets Next trace, bundle and watch the replacement.
  const relative = path.relative(path.dirname(this.resourcePath), replacement)
  const request = './' + relative.split(path.sep).join('/')
  return forwardEntry(this.resourcePath, contents, JSON.stringify(request))
}

export = loader
