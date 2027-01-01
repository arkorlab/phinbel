import fs = require('node:fs');
import mod = require('node:module');
import path = require('node:path');
import url = require('node:url');
import lexer = require('es-module-lexer/js');
import esbuild = require('esbuild');
import core = require('./core.js');
import boundary = require('./next-boundary.js');
import sources = require('./source-rules.js');

interface LoaderContext {
  resourcePath: string;
  rootContext?: string;
  addDependency?(file: string): void;
  addMissingDependency?(file: string): void;
  getResolve?(options: object): (dir: string, name: string) => Promise<string | false>;
  getOptions(): {
    phinbel: string;
    builtinImports?: boolean;
    cacheComponents?: boolean;
    resolveExtensions?: string[];
  };
}

type Entry = { kind: 'require' } | { kind: 'import'; names: string[]; all: boolean };

// Turbopack keeps the entry's filename and package scope after running a loader.
function analyze(file: string, contents: string): Entry {
  const extension = path.extname(file);
  if (extension === '.cjs' || extension === '.cts') return { kind: 'require' };
  const manifest = mod.findPackageJSON(url.pathToFileURL(file));
  const type = manifest && JSON.parse(fs.readFileSync(manifest, 'utf8')).type;
  if (extension === '.js' && type === 'commonjs') return { kind: 'require' };

  // Next accepts JSX in .js. Use the same normalized source for format
  // detection and export spans. TS export assignments become module.exports.
  const loader = extension === '.tsx' ? 'tsx' : ['.ts', '.mts'].includes(extension) ? 'ts' : 'jsx';
  const source = esbuild.transformSync(contents, { loader, sourcefile: file }).code;
  const [, exports, , hasSyntax] = lexer.parse(source, file);
  if (!hasSyntax && extension !== '.mjs' && extension !== '.mts' && type !== 'module') {
    return { kind: 'require' };
  }

  // A wildcard also leaks synthetic CommonJS exports. Preserve explicit
  // bindings (including default), and use * only if the original did.
  const names = exports.flatMap((item) =>
    !item.typeOnly && 'name' in item ? [source.slice(item.start, item.end)] : [],
  );
  const all = exports.some((item) => !item.typeOnly && item.type === 'reexport-all');
  return { kind: 'import', names, all };
}

function loader(this: LoaderContext, contents: string) {
  // Next runs the same loader for RSC and for Client Component SSR, even
  // on the same physical file. Its server-only marker resolves to the
  // throwing entry in the client graph and the empty entry on the server.
  const resolveRoot = this.getResolve?.({});
  if (resolveRoot && this.rootContext) {
    return resolveRoot(this.rootContext, 'server-only').then((marker) => {
      if (marker && /(?:^|[\\/])server-only[\\/]index\.js$/.test(marker)) return contents;
      return rewrite.call(this, contents, resolveRoot);
    });
  }
  return rewrite.call(this, contents, resolveRoot);
}

function rewrite(
  this: LoaderContext,
  contents: string,
  resolveRoot: ReturnType<NonNullable<LoaderContext['getResolve']>> | undefined,
) {
  const { phinbel, cacheComponents, resolveExtensions, builtinImports } = this.getOptions();
  const options: unknown = JSON.parse(phinbel);
  core.validateOptions(options);
  // Only analyze selected package roots. The glob also covers subpaths.
  let entry: Entry | undefined;
  const inspect = () => (entry ??= analyze(this.resourcePath, contents));
  const files = new Set<string>();
  const missing = new Set<string>();
  const resolver = core.createResolver(options);
  const dependencies = { fileDependencies: files, missingDependencies: missing };
  let client: boolean | undefined;
  const skip = () => (client ??= boundary.isClientEntry(this.resourcePath, contents));
  // A relative request can hide package exports from Turbopack. Keep the
  // resolver inputs visible to the watcher, including missing candidates.
  const watch = () => {
    for (const file of files) {
      if (fs.statSync(file, { throwIfNoEntry: false })?.isFile()) this.addDependency?.(file);
    }
    for (const file of missing) {
      if (!fs.existsSync(file)) this.addMissingDependency?.(file);
    }
  };
  if (builtinImports) {
    // The import rewriter checks the client boundary on the same syntax tree.
    const replace = require('./upwind-imports.cjs') as typeof import('./upwind-imports.cjs');
    return replace(this.resourcePath, contents, resolver, resolveRoot, dependencies).finally(watch);
  }
  const replacement = resolver.resolveEntry(this.resourcePath, () => inspect().kind, {
    dependencies,
    cacheComponents,
    resolveExtensions,
    resolveRoot,
    skip,
  });
  const forward = (target: string | undefined) => {
    const rewritten =
      !target && sources.sourceFilter.test(this.resourcePath) && !skip()
        ? resolver.transform(this.resourcePath, contents, dependencies)
        : undefined;
    watch();
    if (!target) return rewritten ?? contents;

    // Absolute paths in JS source are server-root URLs in Turbopack. A static
    // relative request also lets Next trace, bundle and watch the replacement.
    const relative = path.relative(path.dirname(this.resourcePath), target);
    const request = JSON.stringify('./' + relative.split(path.sep).join('/'));
    const info = inspect();
    if (info.kind === 'require') return `module.exports = require(${request})\n`;
    const named = info.names.length ? `export { ${info.names.join(', ')} } from ${request}\n` : '';
    if (info.all) return named + `export * from ${request}\n`;
    return named || `import ${request}\n`;
  };
  return replacement instanceof Promise ? replacement.then(forward) : forward(replacement);
}

export = loader;
