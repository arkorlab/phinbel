import type { Options } from 'prettier';
import * as babel from 'prettier/plugins/babel';
import * as estree from 'prettier/plugins/estree';
import * as graphql from 'prettier/plugins/graphql';
import * as html from 'prettier/plugins/html';
import * as markdown from 'prettier/plugins/markdown';
import * as postcss from 'prettier/plugins/postcss';
import * as typescript from 'prettier/plugins/typescript';
import * as yaml from 'prettier/plugins/yaml';
import { format as print } from 'prettier/standalone';

const plugins = [estree, babel, typescript, postcss, html, graphql, markdown, yaml];
const shared = new Set([
  'arrowParens',
  'bracketSameLine',
  'bracketSpacing',
  'embeddedLanguageFormatting',
  'endOfLine',
  'htmlWhitespaceSensitivity',
  'insertFinalNewline',
  'jsxSingleQuote',
  'objectWrap',
  'printWidth',
  'proseWrap',
  'quoteProps',
  'semi',
  'singleAttributePerLine',
  'singleQuote',
  'tabWidth',
  'trailingComma',
  'useTabs',
  'vueIndentScriptAndStyle',
]);

export function defineConfig<T>(config: T) {
  return config;
}

export async function format(
  fileName: string,
  sourceText: string,
  options: Options & { insertFinalNewline?: boolean } = {},
) {
  if (typeof fileName !== 'string' || typeof sourceText !== 'string')
    throw new TypeError('Expected filename and source strings');
  try {
    for (const [key, value] of Object.entries(options))
      if (!shared.has(key) && value !== undefined)
        throw new Error('Unsupported Worker format option: ' + key);
    const { insertFinalNewline = true, ...settings } = options;
    const text = await print(sourceText, {
      printWidth: 100,
      ...settings,
      filepath: fileName,
      plugins,
    });
    return { code: insertFinalNewline ? text : text.replace(/\r?\n$/, ''), errors: [] };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      code: sourceText,
      errors: [
        { severity: 'Error', message, labels: [], helpMessage: null, codeframe: null, code: null },
      ],
    };
  }
}
