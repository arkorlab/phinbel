import path = require('node:path')
import core = require('./core.js')

interface LoaderContext {
  resourcePath: string
  getOptions(): { phinbel: string }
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
  return `module.exports = require(${JSON.stringify(request)})\n`
}

export = loader
