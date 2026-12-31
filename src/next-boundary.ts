import { createRequire } from 'node:module';

import type { parse, ParserPlugin } from '@babel/parser';

const require = createRequire(import.meta.url);

export function parseModule(file: string, contents: string): ReturnType<typeof parse> {
  const plugins: ParserPlugin[] = [
    'decorators',
    'decoratorAutoAccessors',
    'deprecatedImportAssert',
    'exportDefaultFrom',
  ];
  if (/\.[cm]?tsx?$/.test(file)) plugins.push('typescript');
  if (!/\.[cm]?ts$/.test(file)) plugins.push('jsx');
  const parser = require('@babel/parser') as typeof import('@babel/parser');
  return parser.parse(contents, {
    sourceType: 'unambiguous',
    createImportExpressions: true,
    // Leave diagnostics for the module body to Next.
    errorRecovery: true,
    allowReturnOutsideFunction: true,
    plugins,
  });
}

// Check the original prologue before lowering TS/JSX. A transform can erase
// leading statements and promote a later string into a directive.
export function isClientEntry(file: string, contents: string) {
  if (!contents.includes('use client') && !contents.includes('\\')) return false;
  const { program } = parseModule(file, contents);
  // SWC compares the decoded string, including escaped whitespace.
  return program.directives.some(
    ({ value }) => (value.extra?.expressionValue ?? value.value) === 'use client',
  );
}
