import traverse = require('@babel/traverse');
import boundary = require('./next-boundary.js');

function collect(file: string, contents: string, has: (source: string) => boolean) {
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
      if (!source || !has(source) || node.start == null || node.end == null) return;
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

  return imports;
}
export = collect;
