import oxc = require('oxc-parser');
import boundary = require('./next-boundary.js');

type Reference = { start: number; end: number; source: string; commonjs: boolean };

function freeRequires(program: oxc.Program) {
  // Avoid loading the scope manager for modules without a matching require.
  const analyzeScopes = require('./oxc-scope.cjs') as typeof import('./oxc-scope.cjs');
  const manager = analyzeScopes(program);
  const free = new Set<object>();
  for (const scope of manager.scopes) {
    for (const ref of scope.references) {
      if (ref.identifier.name !== 'require') continue;
      let variable = ref.resolved;
      // Type-only imports and ambient signatures do not bind runtime values. Respect any actual
      // implementation in this scope or another binding in an outer scope.
      while (
        variable &&
        variable.defs.length &&
        variable.defs.every(
          ({ node, parent, isVariableDefinition }) =>
            !isVariableDefinition ||
            ((node.type === 'TSDeclareFunction' || node.type === 'TSModuleDeclaration') &&
              node.declare) ||
            ('importKind' in node && node.importKind === 'type') ||
            (parent && 'importKind' in parent && parent.importKind === 'type'),
        )
      ) {
        let parent = variable.scope.upper;
        while (parent && !parent.set.has('require')) parent = parent.upper;
        variable = parent?.set.get('require') ?? null;
      }
      if (!variable) free.add(ref.identifier);
    }
  }
  return free;
}

function collect(
  file: string,
  contents: string,
  has: (source: string) => boolean,
  skip?: (program: oxc.Program) => boolean,
) {
  const program = boundary.parseModule(file, contents);
  if (skip?.(program)) return [];
  const imports: Reference[] = [];
  let free: Set<object> | undefined;
  function record(node: oxc.Node | null, commonjs = false, callee?: oxc.IdentifierReference) {
    if (!node) return;
    const source =
      node.type === 'Literal'
        ? node.value
        : node.type === 'TemplateLiteral' && !node.expressions.length
          ? node.quasis[0].value.cooked
          : undefined;
    if (typeof source !== 'string' || !has(source)) return;
    if (callee && !(free ??= freeRequires(program)).has(callee)) return;
    imports.push({ start: node.start, end: node.end, source, commonjs });
  }
  new oxc.Visitor({
    ImportDeclaration(n) {
      if (n.importKind !== 'type') record(n.source);
    },
    ExportNamedDeclaration(n) {
      if (n.exportKind !== 'type') record(n.source);
    },
    ExportAllDeclaration(n) {
      if (n.exportKind !== 'type') record(n.source);
    },
    ImportExpression(n) {
      record(n.source);
    },
    TSImportEqualsDeclaration(n) {
      if (n.importKind !== 'type' && n.moduleReference.type === 'TSExternalModuleReference')
        record(n.moduleReference.expression, true);
    },
    CallExpression(n) {
      if (
        !n.optional &&
        n.callee.type === 'Identifier' &&
        n.callee.name === 'require' &&
        n.arguments.length === 1
      )
        record(n.arguments[0], true, n.callee);
    },
  }).visit(program);
  return imports.sort((a, b) => a.start - b.start);
}

export = collect;
