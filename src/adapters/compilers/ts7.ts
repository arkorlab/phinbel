import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import type { Diagnostic } from 'phinbel-typescript-6';

import ts from './ts6.cjs';

interface Options {
  cwd?: string;
  useCaseSensitiveFileNames?: boolean;
  transport?: unknown;
  pipe?: string;
  tsserverPath?: string;
  fs?: unknown;
  collectTiming?: boolean;
}

function diagnostic(d: Diagnostic) {
  const message = {
    code: d.code,
    category: d.category,
    text: ts.flattenDiagnosticMessageText(d.messageText, '\n'),
  };
  if (!d.file || d.start == null) return message;
  const end = d.start + (d.length ?? 0);
  const startPosition = d.file.getLineAndCharacterOfPosition(d.start);
  const endPosition = d.file.getLineAndCharacterOfPosition(end);
  const sourceLines = d.file.text
    .split(/\r\n?|\n/)
    .slice(startPosition.line, endPosition.line + 1)
    .map((text, i) => ({ line: startPosition.line + i, text }));
  return {
    ...message,
    fileName: resolve('/', d.file.fileName),
    pos: d.start,
    end,
    startPosition,
    endPosition,
    sourceLines,
  };
}

function config(data: { config?: unknown; error?: Diagnostic }) {
  return data.error ? { error: diagnostic(data.error) } : { config: data.config };
}

// Use TypeScript's official injected-transport protocol. Keep the caller's
// own transport untouched. The local adapter handles single-file tasks, not
// an interactive language server or the native compiler's remote AST IDs.
export function localCompiler(options: Options) {
  if (options.transport || options.pipe) return options;
  if (options.tsserverPath || options.fs || options.collectTiming)
    throw new Error(
      'Custom TypeScript processes, host callbacks and timing require an explicit transport',
    );
  const cwd = resolve(options.cwd ?? '.');
  const filename = (id: string) => (id.startsWith('file:') ? fileURLToPath(id) : resolve(cwd, id));
  let closed = false;
  function execute(method: string, params: any): any {
    switch (method) {
      case 'initialize':
        return {
          currentDirectory: cwd,
          caseSensitivity: options.useCaseSensitiveFileNames === false ? 0 : 1,
        };
      case 'batchRequests':
        return {
          responses: params.requests.map(
            ({ method, params }: { method: string; params: unknown }) => {
              try {
                return { result: execute(method, params) };
              } catch (e) {
                return { error: e instanceof Error ? e.message : String(e) };
              }
            },
          ),
        };
      case 'getDefaultFormatCodeSettings':
        return ts.getDefaultFormatCodeSettings();
      case 'readConfigFile':
        return config(ts.readConfigFile(filename(params.file), ts.sys.readFile));
      case 'parseConfigFileTextToJson':
        return config(ts.parseConfigFileTextToJson(params.fileName, params.jsonText));
      case 'transpileModule':
      case 'transpileModuleFromFile':
      case 'transpileDeclaration':
      case 'transpileDeclarationFromFile': {
        const fromFile = method.endsWith('FromFile');
        const input = fromFile ? readFileSync(filename(params.fileName), 'utf8') : params.input;
        const options = { ...params.options };
        if (fromFile) options.fileName ??= params.fileName;
        const transpile = method.startsWith('transpileModule')
          ? ts.transpileModule
          : ts.transpileDeclaration;
        const result = transpile(input, options);
        return {
          outputText: result.outputText,
          sourceMapText: result.sourceMapText,
          diagnostics: result.diagnostics?.length ? result.diagnostics.map(diagnostic) : undefined,
        };
      }
      default:
        throw new Error('TypeScript operation requires a compiler transport: ' + method);
    }
  }
  const requestSync = (method: string, payload: string) => {
    if (closed) throw new Error('Client is closed');
    return JSON.stringify(execute(method, payload ? JSON.parse(payload) : undefined)) ?? '';
  };
  return {
    ...options,
    transport: {
      requestSync,
      async request(method: string, payload: string) {
        return { value: requestSync(method, payload) };
      },
      close() {
        closed = true;
      },
    },
  };
}
