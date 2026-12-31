import path = require('node:path');
import type { TransformOptions, TransformResult, OxcError } from 'oxc-transform';

const { getTsconfig, parseTsconfig } = require('get-tsconfig') as typeof import('get-tsconfig');
const { MagicString } = require('magic-string') as typeof import('magic-string');
type SourceMap = NonNullable<TransformResult['map']>;
const remapping = require('@jridgewell/remapping') as (
  maps: SourceMap[],
  load: () => null,
) => SourceMap;

type Config = ReturnType<typeof parseTsconfig>;
interface Options extends TransformOptions {
  tsconfig?: boolean | string | Config;
  inputMap?: TransformResult['map'];
}

class TsconfigCache {
  readonly files = new Map<string, { tsconfig: Config; tsconfigFilePaths: string[] } | null>();
  constructor(
    pnp: boolean,
    readonly file?: string,
  ) {
    if (pnp) throw new Error('Yarn PnP is unavailable inside Workers');
  }
  clear() {
    this.files.clear();
  }
  size() {
    return this.files.size;
  }
}

function resolveTsconfig(filename: string, cache = new TsconfigCache(false)) {
  const key = cache.file ?? path.dirname(path.resolve(filename));
  if (!cache.files.has(key)) {
    const result = cache.file
      ? { path: cache.file, config: parseTsconfig(cache.file) }
      : getTsconfig(key);
    cache.files.set(
      key,
      result ? { tsconfig: result.config, tsconfigFilePaths: [result.path] } : null,
    );
  }
  return cache.files.get(key) ?? null;
}

function transformConfig(opts: Options, config?: Config): TransformOptions {
  const settings = config?.compilerOptions;
  if (!settings) return opts;
  const {
    jsx,
    jsxFactory,
    jsxFragmentFactory,
    jsxImportSource,
    experimentalDecorators,
    emitDecoratorMetadata,
  } = settings;
  const preserve = jsx === 'preserve' || jsx === 'react-native';
  const automatic = jsx === 'react-jsx' || jsx === 'react-jsxdev';
  return {
    ...(jsx && {
      jsx: preserve
        ? 'preserve'
        : {
            runtime: automatic ? 'automatic' : 'classic',
            development: jsx === 'react-jsxdev',
            pragma: jsxFactory,
            pragmaFrag: jsxFragmentFactory,
            importSource: jsxImportSource,
          },
    }),
    ...(experimentalDecorators && { decorator: { legacy: true, emitDecoratorMetadata } }),
    ...opts,
  };
}

function collapseSourcemaps(maps: NonNullable<TransformResult['map']>[]) {
  return remapping([...maps].reverse(), () => null);
}

function message(error: OxcError, filename: string, source: string) {
  const pos = error.labels?.[0]?.start;
  const lines = source.slice(0, pos).split('\n');
  const loc = { file: filename, line: lines.length, column: lines.at(-1)!.length };
  const kind = error.code?.name || 'PARSE_ERROR';
  return { type: 'Error', field0: { id: filename, kind, pos, loc, message: error.message } };
}

// Keep the individual Oxc modules lazy. Each compiler has its own Wasm
// memory and transforming one file should never initialize all of them.
function enhancedTransformSync(
  filename: string,
  source: string,
  opts: Options = {},
  cache?: TsconfigCache,
) {
  const { tsconfig, inputMap, ...options } = opts;
  const resolved =
    typeof tsconfig === 'string' || tsconfig === true
      ? resolveTsconfig(
          path.resolve(opts.cwd ?? '.', filename),
          typeof tsconfig === 'string' ? new TsconfigCache(false, tsconfig) : cache,
        )
      : null;
  const cfg = typeof tsconfig === 'object' ? tsconfig : resolved?.tsconfig;
  const compiler = require('oxc-transform') as typeof import('oxc-transform');
  const result = compiler.transformSync(filename, source, transformConfig(options, cfg));
  const errors = result.errors.filter((err) => err.severity !== 'Warning');
  const warnings = result.errors.filter((err) => err.severity === 'Warning');
  return {
    ...result,
    map: inputMap && result.map ? collapseSourcemaps([inputMap, result.map]) : result.map,
    tsconfigFilePaths: resolved?.tsconfigFilePaths ?? [],
    errors: errors.map((e) => message(e, filename, source)),
    warnings: warnings.map((e) => message(e, filename, source)),
  };
}

// Rolldown decorates the prototype during initialization. Never modify
// magic-string for other packages in the Worker.
class BindingMagicString extends MagicString {
  replaceRegex(search: RegExp, replacement: string) {
    super.replace(search, replacement);
    return search.lastIndex;
  }
}

function unavailable(): never {
  throw new Error(
    'Rolldown native builds, watchers and profiling require a separate build environment',
  );
}
class NativeOperation {
  constructor() {
    unavailable();
  }
}

// Rolldown's experimental entry reads the class as soon as it is imported,
// even for unrelated utilities. Defer the resolver's Wasm memory and VFS
// setup until construction. Return real instances, including their caches.
function resolverClass() {
  return (require('oxc-resolver') as typeof import('oxc-resolver')).ResolverFactory;
}

class ResolverFactory {
  constructor(...args: ConstructorParameters<ReturnType<typeof resolverClass>>) {
    const Resolver = resolverClass();
    return new Resolver(...args);
  }

  static default() {
    return resolverClass().default();
  }

  static [Symbol.hasInstance](value: unknown) {
    return value instanceof resolverClass();
  }
}

export = {
  BindingMagicString,
  TsconfigCache,
  resolveTsconfig,
  collapseSourcemaps,
  BindingBundler: NativeOperation,
  BindingWatcher: NativeOperation,
  BindingDevEngine: NativeOperation,
  BindingCallableBuiltinPlugin: require('./rolldown-plugin.cjs'),
  // The subscriber is optional and only used for opt-in native tracing.
  initTraceSubscriber() {
    if (process.env.ROLLDOWN_LOG) unavailable();
    return null;
  },
  getNativeMemoryStats: unavailable,
  resetNativeMemoryStats: unavailable,
  enhancedTransformSync,
  enhancedTransform: async (...args: Parameters<typeof enhancedTransformSync>) =>
    enhancedTransformSync(...args),
  parse: (...args: unknown[]) => require('oxc-parser/src-js/bindings.js').parse(...args),
  parseSync: (...args: unknown[]) => require('oxc-parser/src-js/bindings.js').parseSync(...args),
  minify: (...args: unknown[]) => require('oxc-minify').minify(...args),
  minifySync: (...args: unknown[]) => require('oxc-minify').minifySync(...args),
  isolatedDeclaration: (...args: unknown[]) =>
    require('oxc-transform').isolatedDeclaration(...args),
  isolatedDeclarationSync: (...args: unknown[]) =>
    require('oxc-transform').isolatedDeclarationSync(...args),
  moduleRunnerTransform: (...args: unknown[]) =>
    require('oxc-transform').moduleRunnerTransform(...args),
  ResolverFactory,
};
