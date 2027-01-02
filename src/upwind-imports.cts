import fs = require('node:fs');
import path = require('node:path');
import collect = require('./static-imports.cjs');
import core = require('./core.js');
import boundary = require('./next-boundary.js');

type Resolve = (dir: string, name: string) => Promise<string | false>;

// The content filter is a fast preselection. Only redirect actual imports,
// leaving unrelated strings, types and locally defined require functions alone.
async function replace(
  file: string,
  contents: string,
  resolver: ReturnType<typeof core.createResolver>,
  resolve?: Resolve,
  dependencies?: Parameters<typeof resolver.resolve>[4],
) {
  const imports = collect(file, contents, resolver.has, boundary.hasClientDirective);

  const dir = path.dirname(file);
  // Keep installed bare shims. Turbopack sometimes returns the project
  // directory for an external, so check that it actually selected a file.
  const shims = new Map<string, boolean>();
  for (const { start, end, source, commonjs } of imports.reverse()) {
    if (resolve && source !== 'node-liblzma' && !source.startsWith('node:')) {
      if (!shims.has(source)) {
        const original = await resolve(dir, source).catch(() => undefined);
        shims.set(
          source,
          original === false ||
            Boolean(original && fs.statSync(original, { throwIfNoEntry: false })?.isFile()),
        );
      }
      if (shims.get(source)) continue;
    }
    const target = resolver.resolve(
      source,
      file,
      null,
      commonjs ? 'require' : 'import',
      dependencies,
    );
    if (!target) continue;
    const request = './' + path.relative(dir, target).split(path.sep).join('/');
    contents = contents.slice(0, start) + JSON.stringify(request) + contents.slice(end);
  }
  return contents;
}

export = replace;
