import oxc = require('oxc-parser');
import analyzeScopes = require('./oxc-scope.cjs');

type Value = oxc.Node | null | undefined;

function name(node: oxc.Node) {
  if (node.type === 'Identifier') return node.name;
  if (node.type === 'Literal' && typeof node.value === 'string') return node.value;
}

// Index by node identity, so shadowed names cannot inherit a helper or a
// static value from another scope. Never load or run the project's code.
function bindings(program: oxc.Program) {
  const constants = new Map<object, oxc.Expression>();
  const imports = new Map<object, string>();
  const nonRuntimeReads = new Set<object>();
  new oxc.Visitor({
    VariableDeclaration(node) {
      if (node.kind !== 'const') return;
      for (const { id, init } of node.declarations) {
        if (id.type === 'Identifier' && init) constants.set(id, init);
      }
    },
    ImportDeclaration(node) {
      if (
        node.importKind === 'type' ||
        !['cf/config', '@cloudflare/config', '@cloudflare/config/public'].includes(
          node.source.value,
        )
      )
        return;
      for (const spec of node.specifiers) {
        if (spec.type === 'ImportNamespaceSpecifier') imports.set(spec.local, '*');
        if (spec.type === 'ImportSpecifier' && spec.importKind !== 'type') {
          const helper = name(spec.imported);
          if (helper === 'defineConfig' || helper === 'defineWorker')
            imports.set(spec.local, helper);
        }
      }
    },
    ExportSpecifier(node) {
      nonRuntimeReads.add(node.local);
    },
    TSTypeQuery(node) {
      // scope-manager resolves the value in `typeof api.date` even in a type.
      let name = node.exprName;
      while (name.type === 'TSQualifiedName') name = name.left;
      if (name.type === 'Identifier') nonRuntimeReads.add(name);
    },
  }).visit(program);

  const helpers = new Map<object, string>();
  const values = new Map<object, { init: oxc.Expression; shared: boolean }>();
  for (const { defs, references } of analyzeScopes(program).variables) {
    if (defs.length !== 1 || references.some((ref) => ref.isWrite() && !ref.init)) continue;
    const init = constants.get(defs[0].name);
    const helper = imports.get(defs[0].name);
    if (!init && !helper) continue;
    // Other runtime uses may mutate an array or object, including through an alias.
    const reads = references.filter((ref) => ref.isRead() && !nonRuntimeReads.has(ref.identifier));
    for (const ref of references) {
      if (helper) helpers.set(ref.identifier, helper);
      if (init)
        values.set(ref.identifier, {
          init,
          shared: reads.length > 1 || (reads.length === 1 && reads[0] !== ref),
        });
    }
  }
  return { helpers, values };
}

type Bindings = ReturnType<typeof bindings>;

function literal(value: Value, env: Bindings): Value {
  let shared = false;
  while (value) {
    if (
      value.type === 'TSAsExpression' ||
      value.type === 'TSSatisfiesExpression' ||
      value.type === 'TSTypeAssertion'
    ) {
      value = value.expression;
      continue;
    }
    if (value.type !== 'Identifier') break;
    const binding = env.values.get(value);
    // Each initializer must precede its use, ruling out forward references and cycles.
    if (!binding || binding.init.end > value.start) return;
    shared ||= binding.shared;
    value = binding.init;
  }
  // Strings are immutable and can safely be shared.
  if (!shared || value?.type === 'Literal' || value?.type === 'TemplateLiteral') return value;
}

function fields(value: Value, env: Bindings): Map<string, oxc.Expression> | undefined {
  if (value?.type !== 'ObjectExpression') return;
  const result = new Map<string, oxc.Expression>();
  for (const prop of value.properties) {
    if (prop.type === 'SpreadElement') {
      const spread = fields(literal(prop.argument, env), env);
      if (!spread) return;
      for (const [key, item] of spread) {
        if (result.has(key)) return;
        result.set(key, item);
      }
      continue;
    }
    // Unknown keys and getters can override an otherwise literal setting.
    if (prop.kind !== 'init' || prop.method || prop.computed) return;
    const key = name(prop.key);
    if (!key || key === '__proto__' || result.has(key)) return;
    result.set(key, prop.value);
  }
  return result;
}

function helperName(callee: oxc.Expression, env: Bindings) {
  if (callee.type === 'Identifier') return env.helpers.get(callee);
  if (
    callee.type === 'MemberExpression' &&
    env.helpers.get(callee.object) === '*' &&
    (!callee.computed || callee.property.type === 'Literal')
  )
    return name(callee.property);
}

// Both CloudflareConfig and its worker field are ConfigInput<T>. A callback
// with one unconditional return can carry static settings even if other
// fields, such as the Worker name or a binding, depend on the current mode.
function config(input: Value, helper: 'defineConfig' | 'defineWorker', env: Bindings) {
  let value = literal(input, env);
  if (value?.type === 'CallExpression') {
    if (value.arguments.length !== 1 || helperName(value.callee, env) !== helper) return;
    value = literal(value.arguments[0], env);
  }
  if (
    value?.type === 'FunctionDeclaration' ||
    value?.type === 'FunctionExpression' ||
    value?.type === 'ArrowFunctionExpression'
  ) {
    if (value.generator || !value.body) return;
    const body = value.body;
    if (body.type === 'BlockStatement') {
      const last = body.body.at(-1);
      if (
        last?.type !== 'ReturnStatement' ||
        !body.body
          .slice(0, -1)
          .every(
            (s) =>
              (s.type === 'ExpressionStatement' && s.directive != null) ||
              (s.type === 'VariableDeclaration' && s.kind === 'const'),
          )
      )
        return;
      value = literal(last.argument, env);
    } else value = literal(body, env);
  }
  return fields(value, env);
}

function text(input: Value, env: Bindings) {
  const value = literal(input, env);
  if (value?.type === 'Literal' && typeof value.value === 'string') return value.value;
  if (value?.type === 'TemplateLiteral' && !value.expressions.length)
    return value.quasis[0].value.cooked;
}

function readFlags(input: Value, env: Bindings): string[] | undefined {
  const array = literal(input, env);
  if (array?.type !== 'ArrayExpression') return;
  const flags: string[] = [];
  for (const element of array.elements) {
    if (element?.type === 'SpreadElement') {
      const spread = readFlags(element.argument, env);
      if (!spread) return;
      flags.push(...spread);
    } else {
      const flag = text(element, env);
      if (!flag) return;
      flags.push(flag);
    }
  }
  return flags;
}

function readWorker(code: string) {
  const { program, errors } = oxc.parseSync('cloudflare.config.ts', code, {
    sourceType: 'module',
    astType: 'ts',
    range: true,
    preserveParens: false,
    showSemanticErrors: true,
  });
  if (errors.length) return;
  let exported: Value;
  for (const node of program.body) {
    if (node.type === 'ExportDefaultDeclaration') exported = node.declaration;
    if (node.type === 'ExportNamedDeclaration' && node.exportKind !== 'type' && !node.source) {
      for (const spec of node.specifiers) {
        if (spec.exportKind !== 'type' && name(spec.exported) === 'default') exported = spec.local;
      }
    }
  }
  if (!exported) return;
  const env = bindings(program);
  const worker = config(exported, 'defineConfig', env)?.get('worker');
  if (!worker) return;
  const settings = config(worker, 'defineWorker', env);
  const date = text(settings?.get('compatibilityDate'), env);
  const list = settings?.get('compatibilityFlags');
  const flags = list ? readFlags(list, env) : [];
  if (date && flags) return { date, flags };
}

export = readWorker;
