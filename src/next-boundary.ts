import { createRequire } from 'node:module';

import type { ParserOptions, Program } from 'oxc-parser';

const require = createRequire(import.meta.url);

// Keep the native binding off the plugin initialization path.
function parser() {
  return require('oxc-parser') as typeof import('oxc-parser');
}

// Turbopack accepts "export v from" in JS. Use the parser already shipped
// for stripTypeScriptTypes to identify only those re-exports. They introduce
// no local bindings. For analysis, a side-effect import has the same source
// and scope. Keep offsets stable; never emit this copy.
function normalizeReexports(file: string, contents: string, options: ParserOptions) {
  const { parse } =
    require('./adapters/node/parser.js') as typeof import('./adapters/node/parser.js');
  const { program } = parse(contents, {
    sourceType: 'unambiguous',
    createImportExpressions: true,
    errorRecovery: true,
    allowReturnOutsideFunction: true,
    plugins: [
      'decorators',
      'decoratorAutoAccessors',
      'deprecatedImportAssert',
      'exportDefaultFrom',
      ...(options.lang === 'jsx' ? [] : ['typescript' as const]),
      ...(options.lang === 'ts' ? [] : ['jsx' as const]),
    ],
  });
  let cursor = 0;
  const parts: string[] = [];
  for (const node of program.body) {
    if (
      node.type !== 'ExportNamedDeclaration' ||
      node.specifiers[0]?.type !== 'ExportDefaultSpecifier'
    )
      continue;
    const start = node.start,
      source = node.source?.start;
    if (start == null || source == null || node.end == null) continue;
    // ASI can separate "export default from" and a following string.
    if (
      node.specifiers[0].exported.name === 'default' &&
      !parser().parseSync(file, contents.slice(start, node.end), options).errors.length
    )
      continue;
    parts.push(contents.slice(cursor, start), 'import'.padEnd(source - start));
    cursor = source;
  }
  return parts.length ? parts.join('') + contents.slice(cursor) : contents;
}

export function parseModule(file: string, contents: string): Program {
  const lang = /\.[cm]?tsx?$/.test(file) ? (file.endsWith('x') ? 'tsx' : 'ts') : 'jsx';
  const options = {
    lang,
    sourceType: 'unambiguous',
    astType: 'ts',
    range: true,
    preserveParens: false,
  } satisfies ParserOptions;
  let result = parser().parseSync(file, contents, options);
  if (result.errors.length && !result.program.body.length && contents.includes('export')) {
    const copy = normalizeReexports(file, contents, options);
    if (copy !== contents) result = parser().parseSync(file, copy, options);
  }
  // Recoverable diagnostics (e.g. CJS top-level return) belong to Next.
  // Never classify a fatal parse failure as a server entry.
  if (result.errors.length && !result.program.body.length) {
    throw new SyntaxError(file + ': ' + result.errors[0].message);
  }
  return result.program;
}

export function isClientEntry(file: string, contents: string) {
  if (!contents.includes('use client') && !contents.includes('\\')) return false;
  return hasClientDirective(parseModule(file, contents));
}

// Inspect the original prologue before lowering TS/JSX. A transform can
// erase a statement and promote a later string to a directive.
export function hasClientDirective(program: Program) {
  return program.body.some(
    (n) =>
      n.type === 'ExpressionStatement' &&
      n.directive != null &&
      n.expression.type === 'Literal' &&
      n.expression.value === 'use client',
  );
}
