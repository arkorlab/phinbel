import { grammars } from './grammars.js';
import * as ast from './portable/ast.js';

export const Lang = {
  JavaScript: 'JavaScript',
  TypeScript: 'TypeScript',
  Tsx: 'Tsx',
  Css: 'Css',
  Html: 'Html',
} as const;

// Complete registration before exporting the native binding's sync API.
await ast.initializeTreeSitter();
await ast.registerDynamicLanguage(
  Object.fromEntries(
    Object.keys(grammars).map((name) => [
      name,
      { libraryPath: name, expandoChar: name === 'Html' || name === 'Css' ? 'µ' : '$' },
    ]),
  ),
);

export const { SgNode, SgRoot, kind, parse, pattern } = ast;
export async function parseAsync(lang: string, source: string) {
  return parse(lang, source);
}

function language(lang: string) {
  return {
    parse: (source: string) => parse(lang, source),
    kind: (name: string) => kind(lang, name),
    pattern: (source: string) => pattern(lang, source),
  };
}
export const js = language(Lang.JavaScript),
  jsx = js,
  ts = language(Lang.TypeScript),
  tsx = language(Lang.Tsx),
  html = language(Lang.Html),
  css = language(Lang.Css);

export default {
  Lang,
  SgNode,
  SgRoot,
  kind,
  parse,
  parseAsync,
  pattern,
  js,
  jsx,
  ts,
  tsx,
  html,
  css,
};
