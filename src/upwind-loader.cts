import fs = require('node:fs');
import mod = require('node:module');
import path = require('node:path');
import url = require('node:url');
import lexer = require('es-module-lexer/js');
import esbuild = require('esbuild');
import core = require('./core.js');

interface LoaderContext {
  resourcePath: string;
  getOptions(): { phinbel: string };
}

// Turbopack keeps the original path and package scope when running a loader.
// Match its module format, including .js entries without a syntax marker.
function entryKind(file: string, contents: string) {
  const extension = path.extname(file);
  if (extension === '.cjs' || extension === '.cts') return 'require';
  if (extension !== '.js') return 'import';
  const manifest = mod.findPackageJSON(url.pathToFileURL(file));
  const type = manifest && JSON.parse(fs.readFileSync(manifest, 'utf8')).type;
  if (type === 'module') return 'import';
  if (type === 'commonjs') return 'require';
  return lexer.parse(contents, file)[3] ? 'import' : 'require';
}

function forwardEsmEntry(file: string, contents: string, request: string) {
  const extension = path.extname(file);
  // Packages can publish TS or JSX directly. Analyze the runtime exports
  // after erasing type declarations, re-exports and overload signatures.
  if (extension !== '.js' && extension !== '.mjs') {
    const loader = extension === '.jsx' ? 'jsx' : extension === '.tsx' ? 'tsx' : 'ts';
    contents = esbuild.transformSync(contents, { loader, sourcefile: file }).code;
    if (!contents) return `import ${request}\n`;
  }
  const [, exports] = lexer.parse(contents, file);
  // A wildcard also leaks synthetic CommonJS exports. Preserve explicit
  // bindings (including default), and use * only if the original did.
  const names = exports.flatMap((item) =>
    !item.typeOnly && 'name' in item ? [contents.slice(item.start, item.end)] : [],
  );
  const all = exports.some((item) => !item.typeOnly && item.type === 'reexport-all');
  const named = names.length ? `export { ${names.join(', ')} } from ${request}\n` : '';
  if (all) return named + `export * from ${request}\n`;
  return named || `import ${request}\n`;
}

function loader(this: LoaderContext, contents: string): string {
  const options: unknown = JSON.parse(this.getOptions().phinbel);
  core.validateOptions(options);
  const kind = entryKind(this.resourcePath, contents);
  const replacement = core.createResolver(options).resolveEntry(this.resourcePath, kind);
  if (!replacement) return contents;

  // Absolute paths in JS source are server-root URLs in Turbopack. A static
  // relative request also lets Next trace, bundle and watch the replacement.
  const relative = path.relative(path.dirname(this.resourcePath), replacement);
  const request = JSON.stringify('./' + relative.split(path.sep).join('/'));
  if (kind === 'require') return `module.exports = require(${request})\n`;
  return forwardEsmEntry(this.resourcePath, contents, request);
}

export = loader;
