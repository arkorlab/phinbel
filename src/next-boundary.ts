import { parse, type ParserPlugin } from '@babel/parser';

// Check the original prologue before lowering TS/JSX. A transform can erase
// leading statements and promote a later string into a directive.
export function isClientEntry(file: string, contents: string) {
  if (!contents.includes('use client')) return false;
  const plugins: ParserPlugin[] = ['decorators-legacy'];
  if (/\.[cm]?tsx?$/.test(file)) plugins.push('typescript');
  if (!/\.[cm]?ts$/.test(file)) plugins.push('jsx');
  const { program } = parse(contents, {
    sourceType: 'unambiguous',
    allowReturnOutsideFunction: true,
    plugins,
  });
  return program.directives.some((directive) => directive.value.value === 'use client');
}
