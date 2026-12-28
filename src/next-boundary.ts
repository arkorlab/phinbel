import { parse, type ParserPlugin } from '@babel/parser';

// Check the original prologue before lowering TS/JSX. A transform can erase
// leading statements and promote a later string into a directive.
export function isClientEntry(file: string, contents: string) {
  if (!contents.includes('use client') && !contents.includes('\\')) return false;
  const plugins: ParserPlugin[] = [
    'decorators',
    'decoratorAutoAccessors',
    'deprecatedImportAssert',
    'exportDefaultFrom',
  ];
  if (/\.[cm]?tsx?$/.test(file)) plugins.push('typescript');
  if (!/\.[cm]?ts$/.test(file)) plugins.push('jsx');
  const { program } = parse(contents, {
    sourceType: 'unambiguous',
    // Only inspect directives. Leave diagnostics for the module body to Next.
    errorRecovery: true,
    allowReturnOutsideFunction: true,
    plugins,
  });
  // SWC compares the decoded string, including escaped whitespace.
  return program.directives.some(
    ({ value }) => (value.extra?.expressionValue ?? value.value) === 'use client',
  );
}
