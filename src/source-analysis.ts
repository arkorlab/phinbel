import { createRequire } from 'node:module';

import type { BlockStatement, Node, Program, VisitorObject } from 'oxc-parser';

const require = createRequire(import.meta.url);

// Loading a plugin without matching source must not load a native binding.
function parser() {
  return require('oxc-parser') as typeof import('oxc-parser');
}

export function parseSource(code: string, entry?: string) {
  const { parseSync } = parser();
  const options = { astType: 'ts', range: true, preserveParens: false } as const;
  // Preserve ESM syntax in transpiled .cts files. Plain CommonJS entries
  // need the same wrapper semantics as the package sources we inspect.
  const moduleOnly = entry && !/\.c[jt]s$/.test(entry);
  const result = parseSync(entry ?? 'package.js', code, {
    ...options,
    sourceType: moduleOnly ? 'module' : 'unambiguous',
  });
  if (!result.errors.length) return result.program;
  // Published CommonJS files may return from the implicit module wrapper.
  // A partial parse must never drive edits or filesystem reads.
  if (!moduleOnly && result.program.sourceType === 'script' && result.program.body.length) {
    const script = parseSync(entry ?? 'package.cjs', code, { ...options, sourceType: 'commonjs' });
    if (!script.errors.length) return script.program;
  }
}

export function visit(program: Program, visitor: VisitorObject) {
  const { Visitor } = parser();
  new Visitor(visitor).visit(program);
}

export function prologueEnd(node: Program | BlockStatement) {
  let pos = node.type === 'Program' ? (node.hashbang?.end ?? 0) : node.start + 1;
  for (const statement of node.body) {
    if (statement.type !== 'ExpressionStatement' || statement.directive == null) break;
    pos = statement.end;
  }
  return pos;
}

function scopes(program: Program) {
  const analyze = require('./oxc-scope.cjs') as typeof import('./oxc-scope.cjs');
  // Treat script-level var declarations as locals in the CommonJS wrapper.
  return analyze(program, program.sourceType !== 'module');
}

export function freeReads(program: Program, manager = scopes(program)) {
  const free = new Set<object>();
  for (const ref of manager.globalScope!.through) {
    if (ref.isRead()) free.add(ref.identifier);
  }
  return free;
}

type Binding = { declaration: Node; written: boolean; reads: object[] };

// Keep the original Oxc nodes as keys. Both the scope manager and visitors
// refer to these exact objects, even when several scopes use the same name.
export function analyzeSource(program: Program) {
  const { visitorKeys } = parser();
  const parents = new Map<object, Node>();
  function index(node: Node, parent?: Node) {
    if (parent) parents.set(node, parent);
    for (const key of visitorKeys[node.type]) {
      const child = Reflect.get(node, key);
      if (Array.isArray(child)) {
        for (const item of child) if (item) index(item, node);
      } else if (child) index(child, node);
    }
  }
  index(program);
  const manager = scopes(program);
  // Reserve bindings in every scope and all unresolved references. A
  // noncomputed property key cannot capture an injected helper.
  const names = new Set(manager.globalScope!.through.map((ref) => ref.identifier.name));
  const bindings = new Map<object, Binding>();
  for (const { name, defs, references } of manager.variables) {
    names.add(name);
    if (defs.length !== 1) continue;
    const declaration = parents.get(defs[0].name);
    if (!declaration) continue;
    const binding: Binding = { declaration, written: false, reads: [] };
    bindings.set(defs[0].name, binding);
    for (const ref of references) {
      bindings.set(ref.identifier, binding);
      if (ref.isWrite() && !ref.init) binding.written = true;
      if (ref.isRead()) binding.reads.push(ref.identifier);
    }
  }

  return {
    program,
    free: freeReads(program, manager),
    parent: (node: object) => parents.get(node),
    binding: (node: Node) => bindings.get(node),
    uid(base: string) {
      let candidate = '_' + base;
      for (let n = 2; names.has(candidate); n++) candidate = '_' + base + n;
      names.add(candidate);
      return candidate;
    },
  };
}

export type SourceAnalysis = ReturnType<typeof analyzeSource>;
