import type { CallExpression, Node } from 'oxc-parser';

import { prologueEnd, visit, type SourceAnalysis } from './source-analysis.js';

export interface Edit {
  start: number;
  end: number;
  value: string;
}

function callOf(node: object, scope: SourceAnalysis) {
  const parent = scope.parent(node);
  if (parent?.type === 'CallExpression' && !parent.optional && parent.callee === node)
    return parent;
}

// Only lift a wrapper if all its uses are direct calls. A stored callback,
// export, reassignment or passing it to another function may require the
// original synchronous contract.
function uses(factory: CallExpression, scope: SourceAnalysis): CallExpression[] {
  const direct = callOf(factory, scope);
  if (direct) return [direct];
  const variable = scope.parent(factory);
  if (variable?.type !== 'VariableDeclarator' || variable.id.type !== 'Identifier') return [];
  const declaration = scope.parent(variable);
  if (
    declaration?.type !== 'VariableDeclaration' ||
    declaration.kind !== 'const' ||
    scope.parent(declaration)?.type === 'ExportNamedDeclaration'
  )
    return [];
  const binding = scope.binding(variable.id);
  if (!binding || binding.written || binding.declaration !== variable) return [];
  const calls: CallExpression[] = [];
  for (const ref of binding.reads) {
    const call = callOf(ref, scope);
    if (!call) return [];
    calls.push(call);
  }
  return calls;
}

function imported(node: Node, scope: SourceAnalysis) {
  if (node.type !== 'Identifier') return false;
  const binding = scope.binding(node);
  if (!binding || binding.written) return false;
  const decl = binding.declaration;
  if (decl.type === 'ImportDefaultSpecifier') {
    const parent = scope.parent(decl);
    return (
      parent?.type === 'ImportDeclaration' &&
      parent.source.value === 'deasync' &&
      parent.importKind !== 'type'
    );
  }
  if (decl.type !== 'VariableDeclarator' || decl.id.type !== 'Identifier') return false;
  const init = decl.init;
  return (
    init?.type === 'CallExpression' &&
    !init.optional &&
    init.callee.type === 'Identifier' &&
    init.callee.name === 'require' &&
    scope.free.has(init.callee) &&
    init.arguments.length === 1 &&
    init.arguments[0].type === 'Literal' &&
    init.arguments[0].value === 'deasync'
  );
}

// Stop at the nearest function. A parameter initializer or class field
// cannot receive an await even when it sits inside an async function.
function container(call: CallExpression, scope: SourceAnalysis) {
  let child: Node = call;
  for (let node = scope.parent(child); node; node = scope.parent(node)) {
    if (
      node.type === 'PropertyDefinition' ||
      node.type === 'AccessorProperty' ||
      node.type === 'StaticBlock'
    )
      return;
    if (
      node.type === 'FunctionDeclaration' ||
      node.type === 'FunctionExpression' ||
      node.type === 'ArrowFunctionExpression'
    ) {
      if (!node.async || node.generator || node.body !== child) return;
      if (child.type === 'BlockStatement' || child.end === node.end) return child;
      return;
    }
    child = node;
  }
}

// Starting a statement with "(" can turn a preceding expression into a
// call in semicolon-free source. A single-statement branch needs no separator.
function boundary(call: CallExpression, scope: SourceAnalysis) {
  for (let node = scope.parent(call); node?.start === call.start; node = scope.parent(node)) {
    if (node.type !== 'ExpressionStatement') continue;
    const parent = scope.parent(node);
    if (parent?.type === 'BlockStatement' || parent?.type === 'SwitchCase') return ';';
  }
  return '';
}

// Plan edits on the original AST so the same offsets can be used with
// static resource and task linking. Never insert await in a sync function.
export function callbackSource(scope: SourceAnalysis) {
  const edits: Edit[] = [];
  const bindings = new Map<string, string>();
  const locals = new Map<Node, string[]>();
  const insert = (pos: number, value: string) => edits.push({ start: pos, end: pos, value });
  let capture = '',
    wait = '';
  visit(scope.program, {
    CallExpression(node) {
      if (node.optional) return;
      const target = node.callee;
      if (
        target.type === 'MemberExpression' &&
        !target.optional &&
        !target.computed &&
        target.property.type === 'Identifier' &&
        target.property.name === 'sleep'
      ) {
        if (!imported(target.object, scope) || !container(node, scope)) return;
        if (!wait) {
          wait = scope.uid('delay');
          bindings.set('wait', wait);
        }
        edits.push({
          start: target.start,
          end: target.end,
          value: boundary(node, scope) + '(await ' + wait,
        });
        insert(node.end, ')');
        return;
      }
      if (!imported(target, scope) || node.arguments.length !== 1) return;
      const calls = uses(node, scope);
      if (!calls.length || calls.some((c) => !container(c, scope))) return;
      if (!capture) {
        capture = scope.uid('capture');
        bindings.set('capture', capture);
      }
      edits.push({ start: target.start, end: target.end, value: capture });
      for (const call of calls) {
        const body = container(call, scope)!;
        const local = scope.uid('completed');
        const names = locals.get(body) ?? [];
        names.push(local);
        locals.set(body, names);
        insert(call.start, boundary(call, scope) + '((' + local + '=');
        insert(
          call.end,
          '),(' + local + '.pending?await ' + local + '.pending:' + local + ').value)',
        );
      }
    },
  });
  for (const [body, variables] of locals) {
    const statement = 'let ' + variables.join(',') + ';';
    if (body.type === 'BlockStatement') {
      insert(prologueEnd(body), '\n' + statement + '\n');
    } else {
      insert(body.start, '{' + statement + 'return (');
      edits.unshift({ start: body.end, end: body.end, value: ');}' });
    }
  }
  return { edits, bindings };
}
