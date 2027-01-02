import fs = require('node:fs');
import path = require('node:path');
const previous = require('phinbel-schema-generator');
const ts = previous.ts as typeof import('phinbel-typescript-6');

interface Options {
  tsProgram?: unknown;
  tsconfig?: string;
  path?: string;
  skipTypeCheck?: boolean;
}

function program(options: Options) {
  if (options.tsconfig || !options.path) return;
  const file = path.resolve(options.path);
  const roots = fs.existsSync(file) ? [file] : fs.globSync(file);
  if (!roots.length) throw new Error('No input files');
  // The generator's default program assumes an installed @types/node.
  // Worker files instead use the compiler's bundled standard declarations.
  // A project with a tsconfig retains the project's own type libraries.
  const compiler = ts.createProgram(roots, {
    noEmit: true,
    emitDecoratorMetadata: true,
    experimentalDecorators: true,
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.CommonJS,
    strictNullChecks: false,
    skipLibCheck: true,
    skipDefaultLibCheck: true,
    esModuleInterop: true,
    types: [],
    ...(ts.version.startsWith('6.') ? { ignoreDeprecations: '6.0' } : {}),
  });
  if (!options.skipTypeCheck) {
    const diagnostics = ts.getPreEmitDiagnostics(compiler);
    if (diagnostics.length) {
      const detail = ts.formatDiagnostics(diagnostics, {
        getCurrentDirectory: () => process.cwd(),
        getCanonicalFileName: (name) => name,
        getNewLine: () => '\n',
      });
      throw Object.assign(new Error('Type check error: ' + detail), { diagnostics });
    }
  }
  return compiler;
}

// v3 owns a remote program. The JavaScript compiler keeps the program in
// process, so dispose drops references instead of sending an RPC message.
function createGenerator(options: Options = {}) {
  if (options.tsProgram)
    throw new Error('A native TypeScript program cannot be passed to the Worker schema generator');
  let inner: ReturnType<typeof previous.createGenerator> | undefined = previous.createGenerator({
    ...options,
    tsProgram: program(options),
  });
  function dispose() {
    inner = undefined;
  }
  return new Proxy(
    { dispose, [Symbol.dispose]: dispose },
    {
      get(target, prop) {
        if (Object.hasOwn(target, prop)) return Reflect.get(target, prop);
        if (!inner) throw new Error('Generator has been disposed');
        const value = Reflect.get(inner, prop);
        return typeof value === 'function' ? value.bind(inner) : value;
      },
    },
  );
}
export = { createGenerator };
