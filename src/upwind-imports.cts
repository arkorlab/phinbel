import fs = require('node:fs');
import path = require('node:path');
import traverse = require('@babel/traverse');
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
  const imports: { start: number; end: number; source: string; commonjs: boolean }[] = [];
  const tree = boundary.parseModule(file, contents);
  traverse.default(tree, {
    'StringLiteral|TemplateLiteral'({ node, parent, scope, parentPath }) {
      const source =
        node.type === 'StringLiteral'
          ? node.value
          : node.type === 'TemplateLiteral' && !node.expressions.length
            ? node.quasis[0].value.cooked
            : undefined;
      if (!source || !resolver.has(source) || node.start == null || node.end == null) return;
      switch (parent.type) {
        case 'ImportDeclaration':
          if (parent.importKind === 'type') return;
          break;
        case 'ExportNamedDeclaration':
        case 'ExportAllDeclaration':
          if (parent.exportKind === 'type') return;
          break;
        case 'ImportExpression':
          if (parent.source !== node) return;
          break;
        case 'TSExternalModuleReference':
          if (
            parentPath?.parent.type === 'TSImportEqualsDeclaration' &&
            parentPath.parent.importKind === 'type'
          )
            return;
          break;
        case 'CallExpression':
          if (
            parent.callee.type !== 'Identifier' ||
            parent.callee.name !== 'require' ||
            parent.arguments.length !== 1 ||
            scope.getBinding('require')
          )
            return;
          break;
        default:
          return;
      }
      imports.push({
        start: node.start,
        end: node.end,
        source,
        commonjs: parent.type === 'CallExpression' || parent.type === 'TSExternalModuleReference',
      });
    },
  });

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
