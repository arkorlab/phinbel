import { createRequire } from 'node:module';

import type { NodePath } from '@babel/traverse';
import type { CallExpression, File, Identifier, Node } from '@babel/types';

type Call = NodePath<CallExpression>;
export interface Edit {
  start: number;
  end: number;
  value: string;
}

function callOf(path: NodePath) {
  const parent = path.parentPath;
  if (parent?.isCallExpression() && parent.node.callee === path.node) return parent;
}

// Only lift a wrapper if all its uses are direct calls. A stored callback,
// export, reassignment or passing it to another function may require the
// original synchronous contract.
function uses(factory: Call): Call[] {
  const direct = callOf(factory);
  if (direct) return [direct];
  const variable = factory.parentPath;
  if (
    !variable.isVariableDeclarator() ||
    variable.node.id.type !== 'Identifier' ||
    !variable.parentPath.isVariableDeclaration({ kind: 'const' }) ||
    variable.parentPath.parentPath.isExportNamedDeclaration()
  )
    return [];
  const binding = variable.scope.getBinding(variable.node.id.name);
  if (!binding?.constant || binding.path !== variable) return [];
  const calls: Call[] = [];
  for (const ref of binding.referencePaths) {
    const call = callOf(ref);
    if (!call) return [];
    calls.push(call);
  }
  return calls;
}

function imported(path: NodePath<Identifier>) {
  const binding = path.scope.getBinding(path.node.name);
  // Babel marks all live imports as non-constant. Reject local writes
  // explicitly, as for static task imports.
  if (!binding || binding.constantViolations.length) return false;
  const decl = binding.path;
  if (decl.isImportDefaultSpecifier() && decl.parentPath.isImportDeclaration()) {
    return (
      decl.parentPath.node.source.value === 'deasync' && decl.parentPath.node.importKind !== 'type'
    );
  }
  if (
    !decl.isVariableDeclarator() ||
    decl.node.id.type !== 'Identifier' ||
    decl.scope.getBinding('require')
  )
    return false;
  const init = decl.node.init;
  return (
    init?.type === 'CallExpression' &&
    init.callee.type === 'Identifier' &&
    init.callee.name === 'require' &&
    init.arguments.length === 1 &&
    init.arguments[0].type === 'StringLiteral' &&
    init.arguments[0].value === 'deasync'
  );
}

function container(call: Call) {
  const fn = call.getFunctionParent();
  if (!fn?.node.async || fn.node.generator || !fn.node.body) return;
  const body = fn.node.body;
  // The containing function can also own a default parameter or contain
  // a class initializer, neither of which admits an await expression.
  const scope = call.find(
    (p) =>
      p.node === body || p.isClassProperty() || p.isClassPrivateProperty() || p.isStaticBlock(),
  );
  if (scope?.node !== body) return;
  if (body.type === 'BlockStatement') return body;
  if (fn.isArrowFunctionExpression() && body.end === fn.node.end) return body;
}

// Starting a statement with "(" can turn a preceding expression into a
// call in semicolon-free source. A single-statement branch needs no separator.
function boundary(call: Call) {
  const statement = call.findParent((p) => p.isStatement());
  return statement?.inList &&
    statement.isExpressionStatement() &&
    statement.node.start === call.node.start
    ? ';'
    : '';
}

// Plan edits on the original AST so the same offsets can be used with
// static resource and task linking. Never insert await in a sync function.
export function callbackSource(ast: File) {
  const { default: traverse } = createRequire(import.meta.url)(
    '@babel/traverse',
  ) as typeof import('@babel/traverse');
  const edits: Edit[] = [];
  const bindings: string[] = [];
  const locals = new Map<Node, string[]>();
  const insert = (pos: number, value: string) => edits.push({ start: pos, end: pos, value });
  let capture = '',
    wait = '';
  traverse(ast, {
    CallExpression(path) {
      const target = path.get('callee');
      if (
        target.isMemberExpression() &&
        !target.node.computed &&
        target.node.property.type === 'Identifier' &&
        target.node.property.name === 'sleep'
      ) {
        const owner = target.get('object');
        if (!owner.isIdentifier() || !imported(owner) || !container(path)) return;
        if (!wait) {
          wait = path.scope.generateUidIdentifier('delay').name;
          bindings.push('wait as ' + wait);
        }
        edits.push({
          start: target.node.start!,
          end: target.node.end!,
          value: boundary(path) + '(await ' + wait,
        });
        insert(path.node.end!, ')');
        return;
      }
      if (!target.isIdentifier() || !imported(target) || path.node.arguments.length !== 1) return;
      const calls = uses(path);
      if (!calls.length || calls.some((c) => !container(c))) return;
      if (!capture) {
        capture = path.scope.generateUidIdentifier('capture').name;
        bindings.push('capture as ' + capture);
      }
      edits.push({ start: target.node.start!, end: target.node.end!, value: capture });
      for (const call of calls) {
        const body = container(call)!;
        const local = call.scope.generateUidIdentifier('completed').name;
        const names = locals.get(body) ?? [];
        names.push(local);
        locals.set(body, names);
        insert(call.node.start!, boundary(call) + '((' + local + '=');
        insert(
          call.node.end!,
          '),(' + local + '.pending?await ' + local + '.pending:' + local + ').value)',
        );
      }
    },
  });
  for (const [body, variables] of locals) {
    const statement = 'let ' + variables.join(',') + ';';
    if (body.type === 'BlockStatement') {
      insert(body.directives.at(-1)?.end ?? body.start! + 1, '\n' + statement + '\n');
    } else {
      insert(body.start!, '{' + statement + 'return (');
      edits.unshift({ start: body.end!, end: body.end!, value: ');}' });
    }
  }
  return { edits, bindings };
}
