import type { Node } from '@babel/types';

import { invalid } from '../validation.js';
import { invalidValue } from './common.js';
import { parse } from './parser.js';

interface Options {
  mode?: string;
  sourceUrl?: string;
  sourceMap?: boolean;
}

function unsupported(type: string): never {
  throw Object.assign(new SyntaxError(type + ' is not supported in strip-only mode'), {
    code: 'ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX',
  });
}
function syntax(code: string) {
  try {
    const file = parse(code, {
      sourceType: 'unambiguous',
      allowAwaitOutsideFunction: true,
      allowReturnOutsideFunction: true,
      allowUndeclaredExports: true,
      createParenthesizedExpressions: true,
      attachComment: false,
      tokens: true,
      errorRecovery: true,
      plugins: ['typescript', 'decorators-legacy', 'decoratorAutoAccessors'],
    });
    // Node also erases a type-only qualified alias (import type A = B.C).
    // That one TypeScript diagnostic is recoverable. Propagate all others.
    const error = file.errors?.find((e) => e.reasonCode !== 'ImportAliasHasImportType');
    if (error) throw error;
    return file;
  } catch (error) {
    if (error instanceof SyntaxError)
      throw Object.assign(error, { code: 'ERR_INVALID_TYPESCRIPT_SYNTAX' });
    throw error;
  }
}

function erased(node: Node): boolean {
  if ('declare' in node && node.declare) return true;
  switch (node.type) {
    case 'TSDeclareFunction':
    case 'TSDeclareMethod':
    case 'TSIndexSignature':
    case 'TSTypeAliasDeclaration':
    case 'TSInterfaceDeclaration':
    case 'TSNamespaceExportDeclaration':
      return true;
    case 'ImportDeclaration':
    case 'TSImportEqualsDeclaration':
      return node.importKind === 'type';
    case 'ExportAllDeclaration':
      return node.exportKind === 'type';
    case 'ExportDefaultDeclaration':
      return erased(node.declaration);
    case 'ExportNamedDeclaration':
      return node.exportKind === 'type' || (!!node.declaration && erased(node.declaration));
    case 'TSModuleDeclaration':
      return (
        !node.body ||
        (node.body.type === 'TSModuleBlock' ? node.body.body.every(erased) : erased(node.body))
      );
    default:
      return false;
  }
}

// Blank ranges in the original source. Retain comments outside type syntax,
// UTF-16 offsets and line breaks. Tokens distinguish punctuation and
// modifiers from identical text in strings, comments and property names.
export function strip(code: string, options: Options = {}) {
  if (typeof code !== 'string') throw invalid('code must be a string');
  if (!options || typeof options !== 'object' || Array.isArray(options))
    throw invalid('options must be an object');
  const { mode = 'strip', sourceUrl = '', sourceMap = false } = options;
  if (mode !== 'strip') throw invalidValue('mode');
  if (sourceMap) throw invalidValue('sourceMap');
  if (typeof sourceUrl !== 'string') throw invalid('sourceUrl must be a string');
  const file = syntax(code);
  const tokens: { start: number; end: number }[] = file.tokens!.filter(
    (token) => typeof token.type !== 'string',
  );
  function next(offset: number) {
    let low = 0,
      high = tokens.length;
    while (low < high) {
      const mid = (low + high) >>> 1;
      if (tokens[mid].start < offset) low = mid + 1;
      else high = mid;
    }
    return low;
  }
  const text = (i: number) => (tokens[i] ? code.slice(tokens[i].start, tokens[i].end) : '');
  const edits: { start: number; end: number; first: string; last: string }[] = [];
  function blank(start: number, end: number, first = '', last = '') {
    edits.push({ start, end, first, last });
  }
  function removeItem(start: number, end: number) {
    const index = next(end);
    blank(start, text(index) === ',' ? tokens[index].end : end);
  }

  function visit(node: Node) {
    const start = node.start!,
      end = node.end!;
    if (erased(node)) {
      // Avoid joining a previous expression to a following continuation.
      const before = next(start) - 1;
      const separator =
        before >= 0 && ![';', '{'].includes(text(before)) && /^[([+\-\/\x60]/.test(text(next(end)));
      blank(start, end, separator ? ';' : '');
      return;
    }
    switch (node.type) {
      case 'TSEnumDeclaration':
      case 'TSModuleDeclaration':
      case 'TSImportEqualsDeclaration':
      case 'TSExportAssignment':
      case 'TSParameterProperty':
        unsupported(node.type);
      case 'TSTypeAssertion':
        // The native stripper leaves the literal <const> marker in place.
        if (
          node.typeAnnotation.type === 'TSTypeReference' &&
          node.typeAnnotation.typeName.type === 'Identifier' &&
          node.typeAnnotation.typeName.name === 'const'
        ) {
          visit(node.expression);
          return;
        }
        unsupported(node.type);
      case 'TSAsExpression':
      case 'TSSatisfiesExpression':
        blank(tokens[next(node.typeAnnotation.start!) - 1].start, end);
        visit(node.expression);
        return;
      case 'TSNonNullExpression':
        blank(end - 1, end);
        visit(node.expression);
        return;
      case 'TSTypeAnnotation':
      case 'TSTypeParameterDeclaration':
      case 'TSTypeParameterInstantiation':
        blank(start, end);
        return;
      case 'ImportSpecifier':
      case 'ExportSpecifier':
        if (
          node.type === 'ImportSpecifier' ? node.importKind === 'type' : node.exportKind === 'type'
        ) {
          removeItem(start, end);
          return;
        }
        break;
      case 'Identifier':
        if (node.name === 'this' && node.typeAnnotation) {
          removeItem(start, end);
          return;
        }
        break;
      case 'ClassDeclaration':
      case 'ClassExpression': {
        if ('abstract' in node && node.abstract) {
          const index = next(node.decorators?.at(-1)?.end ?? start);
          if (text(index) === 'abstract') blank(tokens[index].start, tokens[index].end);
        }
        if (node.implements?.length) {
          const first = next(node.implements[0].start!) - 1;
          blank(tokens[first].start, node.implements.at(-1)!.end!);
        }
        break;
      }
      case 'ClassProperty':
      case 'ClassMethod':
      case 'ClassPrivateProperty':
      case 'ClassPrivateMethod':
      case 'ClassAccessorProperty':
        if ('abstract' in node && node.abstract) {
          blank(start, end);
          return;
        }
        for (
          let i = next(node.decorators?.at(-1)?.end ?? start);
          i < tokens.length && tokens[i].start < node.key.start!;
          i++
        ) {
          if (['private', 'public', 'protected', 'override', 'readonly'].includes(text(i)))
            blank(tokens[i].start, tokens[i].end);
        }
        break;
      case 'ArrowFunctionExpression': {
        // JavaScript disallows a line break after async or before =>.
        // Move a parenthesis into the erased span when it crosses lines.
        const type = node.returnType;
        if (type) {
          const close = tokens[next(type.start!) - 1];
          if (/[\r\n\u2028\u2029]/.test(code.slice(close.end, type.end!))) {
            blank(close.start, close.end);
            blank(type.start!, type.end!, '', ')');
          }
        }
        const params = node.typeParameters;
        if (node.async && params) {
          const open = tokens[next(params.end!)];
          if (/[\r\n\u2028\u2029]/.test(code.slice(params.start!, open.start))) {
            blank(params.start!, params.end!, '(');
            blank(open.start, open.end);
          }
        }
        break;
      }
    }
    if ('optional' in node && node.optional) {
      let at: number | undefined;
      if (
        node.type === 'ClassProperty' ||
        node.type === 'ClassMethod' ||
        node.type === 'ClassPrivateProperty' ||
        node.type === 'ClassPrivateMethod'
      ) {
        at = next(node.key.end!);
        if (text(at) === ']') at++;
      } else if (
        node.type === 'Identifier' ||
        node.type === 'ObjectPattern' ||
        node.type === 'ArrayPattern'
      ) {
        at = next(node.typeAnnotation?.start ?? end) - 1;
      }
      if (at !== undefined && text(at) === '?') blank(tokens[at].start, tokens[at].end);
    }
    if ('definite' in node && node.definite) {
      const id = node.type === 'VariableDeclarator' ? node.id : node;
      if ('typeAnnotation' in id && id.typeAnnotation) {
        const at = next(id.typeAnnotation.start!) - 1;
        if (text(at) === '!') blank(tokens[at].start, tokens[at].end);
      }
    }
    for (const child of Object.values(node)) {
      if (Array.isArray(child)) {
        for (const value of child) if (value?.type) visit(value);
      } else if (child?.type && typeof child.type === 'string') visit(child);
    }
  }

  visit(file.program);
  let result = '',
    offset = 0;
  for (const { start, end, first, last } of edits.sort(
    (a, b) => a.start - b.start || b.end - a.end,
  )) {
    if (start < offset) continue;
    result +=
      code.slice(offset, start) +
      first +
      code.slice(start + first.length, end - last.length).replace(/[^\r\n\u2028\u2029]/g, ' ') +
      last;
    offset = end;
  }
  return result + code.slice(offset) + (sourceUrl ? '\n\n//# sourceURL=' + sourceUrl : '');
}
