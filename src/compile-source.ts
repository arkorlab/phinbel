import type { Node } from 'oxc-parser';

import { analyzeSource, parseSource, prologueEnd, visit } from './source-analysis.js';

// These compilers have several call forms, including Function.apply, an
// alias chosen at runtime, and a cached AsyncFunction constructor. Keep the
// change local to free references, never modifying globalThis or prototypes.
export function compileSource(name: string, code: string, adapter: string) {
  const program = parseSource(code);
  if (!program) return code;
  const { binding, free, parent, uid } = analyzeSource(program);
  const id = uid('phinbelCompiler');
  const edits: { start: number; end: number; value: string }[] = [];
  function edit({ start, end }: Node, member: string) {
    edits.push({ start, end, value: id + '.' + member });
  }
  visit(program, {
    AssignmentExpression({ left, right, operator }) {
      // doT exports through CommonJS. Keep its optional HTML encoder cache
      // private and avoid probing the global object via eval on first import.
      if (
        name === 'dot' &&
        operator === '=' &&
        left.type === 'Identifier' &&
        left.name === '_globals' &&
        binding(left)?.declaration.type === 'VariableDeclarator' &&
        code.slice(right.start, right.end) === 'function(){ return this || (0,eval)("this"); }()'
      )
        edits.push({ start: right.start, end: right.end, value: '{ __proto__: null }' });
    },
    Identifier(node) {
      const symbol = node.name;
      if (symbol !== 'Function' && symbol !== 'AsyncFunction' && symbol !== 'eval') return;
      const owner = parent(node);
      if (!owner || (owner.type === 'CallExpression' && owner.optional)) return;
      const callee = owner.type === 'CallExpression' || owner.type === 'NewExpression';
      if (symbol === 'AsyncFunction') {
        // Only the constructors obtained by these modules from async functions.
        if (
          ['@mdx-js/mdx', '@vinejs/compiler', 'eta'].includes(name) &&
          binding(node)?.declaration.type === 'VariableDeclarator' &&
          (callee || owner.type === 'ConditionalExpression')
        )
          edit(node, 'compileAsync');
        return;
      }
      if (!free.has(node)) return;
      if (symbol === 'eval') {
        // These grammar compilers evaluate a complete, self-contained parser
        // expression or a quoted constant. Do not intercept arbitrary eval.
        if (
          ['pegjs', 'peggy', 'jison', 'jison-lex'].includes(name) &&
          owner.type === 'CallExpression' &&
          owner.callee === node
        )
          edit(node, name === 'jison' ? 'grammar' : 'expression');
        return;
      }
      if (callee) {
        if (owner.callee === node) {
          const argument = owner.arguments[0];
          const call = parent(owner);
          if (
            argument?.type === 'Literal' &&
            typeof argument.value === 'string' &&
            owner.arguments.length === 1 &&
            call?.type === 'CallExpression' &&
            !call.optional &&
            call.callee === owner &&
            !call.arguments.length
          ) {
            if (
              /^return (?:Object\.getPrototypeOf)?\(async function\(\)\{\}\)\.constructor;?$/.test(
                argument.value,
              )
            ) {
              edit(call, 'compileAsync');
              return;
            }
            if (/^return this;?$/.test(argument.value)) {
              edits.push({ start: call.start, end: call.end, value: 'globalThis' });
              return;
            }
          }
          edit(node, 'compile');
        } else if (
          owner.callee.type === 'Identifier' &&
          (((name === 'pg-query-emscripten' || name === '@npcz/magic') &&
            owner.callee.name === 'newFunc') ||
            ((name === 're2-wasm' || name === 'node-unrar-js' || name === 'zstd-codec') &&
              owner.callee.name === 'new_'))
        ) {
          edit(node, 'compile');
        }
      } else if (
        (owner.type === 'MemberExpression' &&
          owner.object === node &&
          !owner.optional &&
          !owner.computed &&
          owner.property.type === 'Identifier' &&
          owner.property.name === 'apply') ||
        owner.type === 'ConditionalExpression' ||
        owner.type === 'VariableDeclarator' ||
        (owner.type === 'AssignmentExpression' && owner.right === node)
      ) {
        edit(node, 'compile');
      }
    },
    MemberExpression(node) {
      const { object, property, computed } = node;
      if (
        !computed &&
        object.type === 'Identifier' &&
        object.name === 'globalThis' &&
        property.type === 'Identifier' &&
        property.name === 'Function' &&
        free.has(object) &&
        parent(node)?.type === 'NewExpression'
      )
        edit(node, 'compile');
    },
  });
  if (!edits.length) return code;
  // Preserve directive prologues, source type and the package's relative imports.
  const at = prologueEnd(program);
  const declaration =
    program.sourceType === 'module'
      ? 'import * as ' + id + ' from ' + adapter
      : 'const ' + id + ' = require(' + adapter + ')';
  for (const edit of edits.sort((a, b) => b.start - a.start))
    code = code.slice(0, edit.start) + edit.value + code.slice(edit.end);
  return code.slice(0, at) + '\n' + declaration + ';\n' + code.slice(at);
}
