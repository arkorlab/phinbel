import {
  parse,
  type Program,
  type BinaryOperator,
  type Expression,
  type Super,
  type SpreadElement,
  type PrivateIdentifier,
} from 'acorn';

// Only for trusted template inputs. This evaluator deliberately supports a
// subset of expressions. No VM, implicit Worker globals or runtime codegen.
// Helpers passed by the caller have all the privileges of the caller.
type Scope = Record<string, any>;
const standard: Scope = {
  undefined,
  NaN,
  Infinity,
  Math,
  Number,
  String,
  Boolean,
  JSON,
  parseInt,
  parseFloat,
  isFinite,
  isNaN,
};
const forbidden = new Set([
  '__proto__',
  'prototype',
  'constructor',
  'caller',
  'callee',
  'arguments',
]);
const stringMethods = new Set([
  'trim',
  'trimStart',
  'trimEnd',
  'slice',
  'substring',
  'toUpperCase',
  'toLowerCase',
  'includes',
  'startsWith',
  'endsWith',
  'indexOf',
  'split',
  'padStart',
  'padEnd',
  'replace',
  'replaceAll',
  'charAt',
]);
const arrayMethods = new Set(['at', 'join', 'slice', 'includes', 'indexOf', 'concat']);
function unsupported(node: { type: string }): never {
  throw new SyntaxError('Unsupported template expression: ' + node.type);
}

function key(name: unknown) {
  if (typeof name !== 'string' && typeof name !== 'number')
    throw new TypeError('Expected a property name');
  if (forbidden.has(String(name))) throw new TypeError('Unsupported template property ' + name);
  return String(name);
}

function binary(op: BinaryOperator, a: any, b: any) {
  switch (op) {
    case '==':
      return a == b;
    case '!=':
      return a != b;
    case '===':
      return a === b;
    case '!==':
      return a !== b;
    case '<':
      return a < b;
    case '>':
      return a > b;
    case '<=':
      return a <= b;
    case '>=':
      return a >= b;
    case '+':
      return a + b;
    case '-':
      return a - b;
    case '/':
      return a / b;
    case '*':
      return a * b;
    case '**':
      return a ** b;
    case '%':
      return a % b;
    case '<<':
      return a << b;
    case '>>':
      return a >> b;
    case '>>>':
      return a >>> b;
    case '&':
      return a & b;
    case '|':
      return a | b;
    case '^':
      return a ^ b;
    case 'in':
      return Object.hasOwn(b, key(a));
    default:
      throw new SyntaxError('Unsupported template operator ' + op);
  }
}

export function createContext(input: Scope = {}) {
  return input;
}

export function runInContext(source: string, locals: Scope) {
  function lookup(node: Expression | Super, optional = false): { value: any; owner?: any } {
    if (node.type === 'Identifier') {
      const name = key(node.name);
      if (Object.hasOwn(locals, name)) return { value: locals[name] };
      if (Object.hasOwn(standard, name)) return { value: standard[name] };
      if (optional) return { value: undefined };
      throw new ReferenceError(name + ' is not defined');
    }
    if (node.type !== 'MemberExpression') return unsupported(node);
    const owner = visit(node.object);
    if (owner == null) {
      if (node.optional) return { value: undefined };
      throw new TypeError('Cannot read a template property from ' + owner);
    }
    const name = key(
      !node.computed && node.property.type === 'Identifier'
        ? node.property.name
        : node.property.type === 'PrivateIdentifier'
          ? unsupported(node.property)
          : visit(node.property),
    );
    if (
      Object.hasOwn(owner, name) ||
      (Array.isArray(owner) && arrayMethods.has(name)) ||
      (typeof owner === 'string' && stringMethods.has(name))
    )
      return { value: owner[name], owner };
    return { value: undefined, owner };
  }
  function assign(name: string, value: unknown) {
    Object.defineProperty(locals, key(name), {
      value,
      enumerable: true,
      writable: true,
      configurable: true,
    });
    return value;
  }
  function visit(node: Expression | Super | SpreadElement | PrivateIdentifier): any {
    switch (node.type) {
      case 'Literal':
        return node.value;
      case 'Identifier':
      case 'MemberExpression':
        return lookup(node).value;
      case 'ThisExpression':
        return locals;
      case 'ChainExpression':
        return visit(node.expression);
      case 'CallExpression': {
        const { value, owner } = lookup(node.callee);
        if (node.optional && value == null) return undefined;
        if (typeof value !== 'function') throw new TypeError('Expected a template helper');
        return Reflect.apply(value, owner, node.arguments.map(visit));
      }
      case 'BinaryExpression':
        return binary(node.operator, visit(node.left), visit(node.right));
      case 'LogicalExpression': {
        const left = visit(node.left);
        if (node.operator === '&&') return left && visit(node.right);
        if (node.operator === '||') return left || visit(node.right);
        return left ?? visit(node.right);
      }
      case 'UnaryExpression': {
        if (node.operator === 'typeof' && node.argument.type === 'Identifier')
          return typeof lookup(node.argument, true).value;
        const value = visit(node.argument);
        switch (node.operator) {
          case '!':
            return !value;
          case '+':
            return +value;
          case '-':
            return -value;
          case '~':
            return ~value;
          case 'typeof':
            return typeof value;
          case 'void':
            return undefined;
          default:
            return unsupported(node);
        }
      }
      case 'ConditionalExpression':
        return visit(node.test) ? visit(node.consequent) : visit(node.alternate);
      case 'ArrayExpression':
        return node.elements.map((el) => el && visit(el));
      case 'ObjectExpression':
        return Object.fromEntries(
          node.properties.map((p) => {
            if (p.type !== 'Property' || p.kind !== 'init' || p.method) return unsupported(p);
            return [
              key(!p.computed && p.key.type === 'Identifier' ? p.key.name : visit(p.key)),
              visit(p.value),
            ];
          }),
        );
      case 'TemplateLiteral':
        return node.quasis.reduce(
          (s, q, i) => s + (i ? String(visit(node.expressions[i - 1])) : '') + q.value.cooked,
          '',
        );
      case 'AssignmentExpression':
        if (node.operator !== '=') return unsupported(node);
        if (node.left.type === 'Identifier') return assign(node.left.name, visit(node.right));
        // A PostHTML locals script can use module.exports = {...}. Return the
        // value to the caller without mutating a bundle-wide CommonJS module.
        if (
          node.left.type === 'MemberExpression' &&
          !node.left.computed &&
          node.left.object.type === 'Identifier' &&
          node.left.object.name === 'module' &&
          node.left.property.type === 'Identifier' &&
          node.left.property.name === 'exports'
        )
          return visit(node.right);
        return unsupported(node);
      default:
        return unsupported(node);
    }
  }
  // PostHTML turns <if>/<elseif> and <switch> into statements whose last
  // expression is the index of the branch to render.
  let result: unknown;
  function run(statement: Program['body'][number]): boolean {
    switch (statement.type) {
      case 'EmptyStatement':
        return false;
      case 'ExpressionStatement':
        result = visit(statement.expression);
        return false;
      case 'VariableDeclaration':
        for (const { id, init } of statement.declarations) {
          if (id.type !== 'Identifier') unsupported(id);
          assign(id.name, init ? visit(init) : undefined);
        }
        return false;
      case 'BlockStatement':
        return statement.body.some(run);
      case 'IfStatement': {
        const branch = visit(statement.test) ? statement.consequent : statement.alternate;
        if (!branch) {
          result = undefined;
          return false;
        }
        return run(branch);
      }
      case 'BreakStatement':
        if (statement.label) return unsupported(statement);
        return true;
      case 'SwitchStatement': {
        const cases = statement.cases;
        const target = visit(statement.discriminant);
        let index = cases.findIndex((c) => c.test != null && visit(c.test) === target);
        if (index < 0) index = cases.findIndex((c) => !c.test);
        result = undefined;
        if (index >= 0) for (const item of cases.slice(index)) if (item.consequent.some(run)) break;
        return false;
      }
      default:
        return unsupported(statement);
    }
  }
  parse(source, { ecmaVersion: 'latest' }).body.some(run);
  return result;
}

export default { createContext, runInContext };
