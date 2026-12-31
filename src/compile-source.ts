import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

// These compilers have several call forms, including Function.apply, an
// alias chosen at runtime, and a cached AsyncFunction constructor. Keep the
// change local to free references, never modifying globalThis or prototypes.
export function compileSource(name: string, code: string, adapter: string) {
  const { parse } = require('@babel/parser') as typeof import('@babel/parser');
  const { default: traverse } = require('@babel/traverse') as typeof import('@babel/traverse');
  let tree;
  try {
    tree = parse(code, { sourceType: 'unambiguous', allowReturnOutsideFunction: true });
  } catch {
    return code;
  }
  type Range = { start?: number | null; end?: number | null };
  const edits: { start: number; end: number; value: string }[] = [];
  let id = '';
  function edit({ start, end }: Range, member: string) {
    if (start != null && end != null) edits.push({ start, end, value: id + '.' + member });
  }
  traverse(tree, {
    Program(path) {
      id = path.scope.generateUidIdentifier('phinbelCompiler').name;
    },
    AssignmentExpression(path) {
      if (name !== 'dot') return;
      // doT exports through CommonJS. Keep its optional HTML encoder cache
      // private and avoid probing the global object via eval on first import.
      const { left, right, operator } = path.node;
      if (
        operator === '=' &&
        left.type === 'Identifier' &&
        left.name === '_globals' &&
        path.scope.getBinding(left.name)?.path.isVariableDeclarator() &&
        code.slice(right.start!, right.end!) === 'function(){ return this || (0,eval)("this"); }()'
      )
        edits.push({ start: right.start!, end: right.end!, value: '{ __proto__: null }' });
    },
    ReferencedIdentifier(path) {
      const symbol = path.node.name;
      if (symbol !== 'Function' && symbol !== 'AsyncFunction' && symbol !== 'eval') return;
      const parent = path.parentPath;
      const callee = parent.isCallExpression() || parent.isNewExpression();
      if (symbol === 'AsyncFunction') {
        // Only the constructors obtained by these modules from async functions.
        if (
          ['@mdx-js/mdx', '@vinejs/compiler', 'eta'].includes(name) &&
          path.scope.getBinding(symbol)?.path.isVariableDeclarator() &&
          (callee || parent.isConditionalExpression())
        )
          edit(path.node, 'compileAsync');
        return;
      }
      if (path.scope.hasBinding(symbol, { noGlobals: true })) return;
      if (symbol === 'eval') {
        // These grammar compilers evaluate a complete, self-contained parser
        // expression or a quoted constant. Do not intercept arbitrary eval.
        if (
          ['pegjs', 'peggy', 'jison', 'jison-lex'].includes(name) &&
          parent.isCallExpression() &&
          parent.node.callee === path.node
        )
          edit(path.node, name === 'jison' ? 'grammar' : 'expression');
        return;
      }
      if (parent.isNewExpression() || parent.isCallExpression()) {
        if (parent.node.callee === path.node) {
          const argument = parent.node.arguments[0];
          const call = parent.parentPath;
          if (
            argument?.type === 'StringLiteral' &&
            parent.node.arguments.length === 1 &&
            call.isCallExpression() &&
            call.node.callee === parent.node &&
            !call.node.arguments.length
          ) {
            if (
              /^return (?:Object\.getPrototypeOf)?\(async function\(\)\{\}\)\.constructor;?$/.test(
                argument.value,
              )
            ) {
              edit(call.node, 'compileAsync');
              return;
            }
            if (/^return this;?$/.test(argument.value)) {
              edits.push({ start: call.node.start!, end: call.node.end!, value: 'globalThis' });
              return;
            }
          }
          edit(path.node, 'compile');
        } else if (
          parent.node.callee.type === 'Identifier' &&
          (((name === 'pg-query-emscripten' || name === '@npcz/magic') &&
            parent.node.callee.name === 'newFunc') ||
            ((name === 're2-wasm' || name === 'node-unrar-js' || name === 'zstd-codec') &&
              parent.node.callee.name === 'new_'))
        ) {
          edit(path.node, 'compile');
        }
      } else if (
        (parent.isMemberExpression() &&
          parent.node.object === path.node &&
          !parent.node.computed &&
          parent.node.property.type === 'Identifier' &&
          parent.node.property.name === 'apply') ||
        parent.isConditionalExpression() ||
        parent.isVariableDeclarator() ||
        parent.isAssignmentExpression()
      ) {
        edit(path.node, 'compile');
      }
    },
    MemberExpression(path) {
      const { object, property, computed } = path.node;
      if (
        !computed &&
        object.type === 'Identifier' &&
        object.name === 'globalThis' &&
        property.type === 'Identifier' &&
        property.name === 'Function' &&
        !path.scope.hasBinding('globalThis', { noGlobals: true }) &&
        path.parentPath.isNewExpression()
      )
        edit(path.node, 'compile');
    },
  });
  if (!edits.length) return code;
  // Preserve directive prologues, source type and the package's relative imports.
  const { program } = tree;
  const at = program.directives.at(-1)?.end ?? program.interpreter?.end ?? 0;
  const binding =
    program.sourceType === 'module'
      ? 'import * as ' + id + ' from ' + adapter
      : 'const ' + id + ' = require(' + adapter + ')';
  for (const edit of edits.sort((a, b) => b.start - a.start))
    code = code.slice(0, edit.start) + edit.value + code.slice(edit.end);
  return code.slice(0, at) + '\n' + binding + ';\n' + code.slice(at);
}
