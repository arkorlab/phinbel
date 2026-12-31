import parser = require('@babel/parser');
import traverse = require('@babel/traverse');

type Path = traverse.NodePath<import('@babel/types').Node | null | undefined>;

// Inspect only declarative values. In particular, don't load the entrypoint,
// execute a factory, or evaluate bindings and other project code.
function literal(path: Path): Path {
  if (path.isTSAsExpression()) return literal(path.get('expression'));
  if (path.isTSSatisfiesExpression()) return literal(path.get('expression'));
  if (path.isTSTypeAssertion()) return literal(path.get('expression'));
  if (!path.isIdentifier()) return path;
  const binding = path.scope.getBinding(path.node.name);
  if (
    binding?.kind !== 'const' ||
    !binding.constant ||
    !binding.path.isVariableDeclarator() ||
    !binding.path.get('id').isIdentifier() ||
    binding.path.node.end! > path.node.start!
  )
    return path;
  const init = literal(binding.path.get('init'));
  // Strings are immutable. An array or object may have been changed by any
  // other expression that references it. A named export alone is not a use.
  if (
    init.isStringLiteral() ||
    init.isTemplateLiteral() ||
    binding.referencePaths.every(
      (ref) =>
        ref.node === path.node ||
        ref.isExportNamedDeclaration() ||
        ref.parentPath?.isExportSpecifier(),
    )
  )
    return init;
  return path;
}

function fields(path: Path): Map<string, Path> | undefined {
  if (!path.isObjectExpression()) return;
  const result = new Map<string, Path>();
  for (const prop of path.get('properties')) {
    if (prop.isSpreadElement()) {
      const spread = fields(literal(prop.get('argument')));
      if (!spread) return;
      for (const [name, value] of spread) {
        if (result.has(name)) return;
        result.set(name, value);
      }
      continue;
    }
    // Unknown keys and getters can override an otherwise literal setting.
    if (!prop.isObjectProperty() || prop.node.computed) return;
    const key = prop.node.key;
    const name =
      key.type === 'Identifier' ? key.name : key.type === 'StringLiteral' ? key.value : undefined;
    if (!name || name === '__proto__' || result.has(name)) return;
    result.set(name, prop.get('value'));
  }
  return result;
}

// Both CloudflareConfig and its worker field are ConfigInput<T>. A callback
// with one unconditional return can carry static settings even if other
// fields, such as the Worker name or a binding, depend on the current mode.
function config(value: Path, helper: 'defineConfig' | 'defineWorker') {
  let path = literal(value);
  if (path.isCallExpression()) {
    const callee = path.get('callee');
    const args = path.get('arguments');
    if (
      args.length !== 1 ||
      !['cf/config', '@cloudflare/config', '@cloudflare/config/public'].some((module) =>
        callee.referencesImport(module, helper),
      )
    )
      return;
    path = literal(args[0]);
  }
  if (path.isFunction()) {
    if (path.node.generator) return;
    const body = path.get('body');
    if (body.isBlockStatement()) {
      const statements = body.get('body');
      const last = statements.pop();
      if (
        !last?.isReturnStatement() ||
        !statements.every((s) => s.isVariableDeclaration({ kind: 'const' }))
      )
        return;
      path = literal(last.get('argument'));
    } else path = literal(body);
  }
  return fields(path);
}

function text(path: Path) {
  const value = literal(path);
  if (value.isStringLiteral()) return value.node.value;
  if (value.isTemplateLiteral() && !value.node.expressions.length)
    return value.node.quasis[0].value.cooked;
}

function readFlags(path: Path): string[] | undefined {
  const array = literal(path);
  if (!array.isArrayExpression()) return;
  const flags: string[] = [];
  for (const element of array.get('elements')) {
    if (element.isSpreadElement()) {
      const spread = readFlags(element.get('argument'));
      if (!spread) return;
      flags.push(...spread);
    } else {
      const flag = text(element);
      if (!flag) return;
      flags.push(flag);
    }
  }
  return flags;
}

function readWorker(code: string) {
  const tree = parser.parse(code, { sourceType: 'module', plugins: ['typescript'] });
  let exported: Path | undefined;
  traverse.default(tree, {
    ExportDefaultDeclaration(path) {
      if (path.parentPath.isProgram()) exported = path.get('declaration');
    },
    ExportSpecifier(path) {
      const parent = path.parentPath;
      if (
        parent.isExportNamedDeclaration() &&
        parent.parentPath.isProgram() &&
        !parent.node.source &&
        path.get('exported').isIdentifier({ name: 'default' })
      )
        exported = path.get('local');
    },
  });
  if (!exported) return;
  const worker = config(exported, 'defineConfig')?.get('worker');
  if (!worker) return;
  const settings = config(worker, 'defineWorker');
  const value = settings?.get('compatibilityDate');
  const date = value && text(value);
  const list = settings?.get('compatibilityFlags');
  const flags = list ? readFlags(list) : [];
  if (date && flags) return { date, flags };
}

export = readWorker;
