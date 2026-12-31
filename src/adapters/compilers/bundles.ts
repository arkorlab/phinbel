import { mkdirSync, writeFileSync } from 'node:fs';
import { basename, dirname, extname, join, relative, resolve } from 'node:path';

import { build as bundle, type BuildOptions, type OutputFile } from 'esbuild-wasm';

// These packages normally start a service, load a native compiler or read
// generated code from a V8 cache. Restrict the replacement to one-shot,
// local source builds. Never silently drop a plugin, loader, or asset policy.
function supported(options: object, known: string[]) {
  for (const [key, value] of Object.entries(options)) {
    if (value !== undefined && !known.includes(key))
      throw new Error('Unsupported Worker build option: ' + key);
  }
}
function disabled(options: object, known: string[]) {
  for (const key of known)
    if ((options as Record<string, unknown>)[key])
      throw new Error('Unsupported Worker build option: ' + key);
}
function strings(values: string[] | undefined, name: string) {
  if (values && (!Array.isArray(values) || !values.every((s) => typeof s === 'string')))
    throw new TypeError(name + ' must be an array of strings');
  return values;
}

interface NccOptions {
  target?: string;
  externals?: string[];
  minify?: boolean;
  sourceMap?: boolean;
}

export async function ncc(entry: string, options: NccOptions = {}) {
  supported(options, [
    'target',
    'externals',
    'minify',
    'sourceMap',
    'quiet',
    'debugLog',
    'cache',
    'assetBuilds',
    'watch',
    'v8cache',
    'license',
    'sourceMapRegister',
  ]);
  disabled(options, ['cache', 'assetBuilds', 'watch', 'v8cache', 'license', 'sourceMapRegister']);
  const source = resolve(entry);
  const format = /\.m[jt]s$/.test(source) ? 'esm' : 'cjs';
  const name = format === 'esm' ? 'index.mjs' : 'index.js';
  const out = dirname(source);
  const result = await bundle({
    absWorkingDir: out,
    entryPoints: [source],
    allowOverwrite: true,
    bundle: true,
    format,
    platform: 'node',
    logLevel: 'silent',
    write: false,
    outfile: join(out, name),
    target: options.target ?? 'es2015',
    external: strings(options.externals, 'externals'),
    minify: options.minify,
    sourcemap: options.sourceMap ? 'linked' : false,
  });
  const assets = Object.create(null);
  let code: string | undefined, map: string | undefined;
  for (const file of result.outputFiles) {
    const id = relative(out, file.path);
    if (id === name) code = file.text;
    else {
      if (id === name + '.map') map = file.text;
      assets[id] = { source: Buffer.from(file.contents), permissions: 0o666 };
    }
  }
  if (code === undefined) throw new Error('No output for ' + entry);
  return { code, map, assets };
}

type Entry = string | string[] | Record<string, string>;
function entries(input: Entry) {
  if (typeof input === 'string') return [input];
  if (Array.isArray(input)) return strings(input, 'entry')!;
  if (
    !input ||
    typeof input !== 'object' ||
    !Object.values(input).every((v) => typeof v === 'string')
  )
    throw new TypeError('Expected source entry paths');
  return input;
}

interface TsOptions {
  entry?: Entry;
  cwd?: string;
  format?: string | string[];
  outDir?: string;
  platform?: BuildOptions['platform'];
  target?: BuildOptions['target'];
  sourcemap?: boolean | 'inline';
  define?: Record<string, string>;
  external?: string[];
  minify?: boolean;
  write?: boolean;
  treeshake?: boolean;
  bundle?: boolean;
}

export function defineConfig<T>(config: T) {
  return config;
}
async function runTs(config: TsOptions) {
  supported(config, [
    'entry',
    'cwd',
    'outDir',
    'format',
    'platform',
    'target',
    'sourcemap',
    'define',
    'external',
    'minify',
    'write',
    'treeshake',
    'bundle',
    'config',
    'clean',
    'dts',
    'watch',
    'logLevel',
    'silent',
  ]);
  disabled(config, ['config', 'clean', 'dts', 'watch']);
  const cwd = resolve(config.cwd ?? process.cwd());
  const outDir = resolve(cwd, config.outDir ?? 'dist');
  const input = entries(config.entry ?? 'src/index.ts');
  const formats = Array.isArray(config.format) ? config.format : [config.format ?? 'esm'];
  if (!formats.length || formats.some((v) => v !== 'cjs' && v !== 'esm'))
    throw new Error('Expected esm or cjs');
  const chunks = [];
  const inlinedDeps = new Map<string, Set<string>>();
  for (const format of formats) {
    const result = await bundle({
      absWorkingDir: cwd,
      entryPoints: input,
      format: format as 'esm' | 'cjs',
      platform: config.platform ?? 'node',
      target: config.target,
      external: strings(config.external, 'external'),
      outdir: outDir,
      outExtension: { '.js': format === 'esm' ? '.mjs' : '.cjs' },
      write: false,
      logLevel: 'silent',
      metafile: true,
      bundle: config.bundle ?? true,
      treeShaking: config.treeshake,
      minify: config.minify,
      define: config.define,
      sourcemap: config.sourcemap,
    });
    for (const [name, source] of Object.entries(result.metafile.inputs)) {
      for (const entry of source.imports) {
        if (entry.external) continue;
        const match = /(?:^|\/)node_modules\/((?:@[^/]+\/)?[^/]+)(?:\/|$)/.exec(entry.path);
        if (!match) continue;
        const importers = inlinedDeps.get(match[1]) ?? new Set<string>();
        importers.add(resolve(cwd, name));
        inlinedDeps.set(match[1], importers);
      }
    }
    for (const file of result.outputFiles) {
      const fileName = relative(outDir, file.path);
      const meta = result.metafile.outputs[relative(cwd, file.path)];
      const common = { outDir, fileName, name: basename(fileName, extname(fileName)) };
      if (/\.[cm]js$/.test(fileName)) {
        chunks.push({
          ...common,
          type: 'chunk',
          code: file.text,
          imports: meta?.imports.map((i) => i.path) ?? [],
          exports: meta?.exports ?? [],
          isEntry: !!meta?.entryPoint,
          facadeModuleId: meta?.entryPoint ? resolve(cwd, meta.entryPoint) : null,
        });
      } else chunks.push({ ...common, type: 'asset', source: file.contents });
    }
    if (config.write !== false) writeOutput(result.outputFiles, outDir);
  }
  return {
    chunks,
    config: { ...config, cwd, outDir, format: formats },
    inlinedDeps,
    async [Symbol.asyncDispose]() {},
  };
}
export async function build(config: TsOptions | TsOptions[] = {}) {
  const bundles = [];
  for (const item of Array.isArray(config) ? config : [config]) bundles.push(await runTs(item));
  return {
    bundles,
    watch: {
      async close() {},
      async restart() {
        return build(config);
      },
    },
  };
}

function writeOutput(files: OutputFile[], dir: string) {
  for (const file of files) {
    const path = relative(dir, file.path);
    if (path === '..' || path.startsWith('../')) throw new Error('Output escapes outDir: ' + path);
  }
  for (const file of files) {
    mkdirSync(dirname(file.path), { recursive: true });
    writeFileSync(file.path, file.contents);
  }
}

interface RspackOptions {
  context?: string;
  entry?: string | Record<string, string>;
  mode?: 'development' | 'production' | 'none';
  target?: string;
  devtool?: false | 'source-map' | 'inline-source-map';
  externals?: string[];
  output?: { path?: string; filename?: string; module?: boolean };
  optimization?: { minimize?: boolean };
}
class Stats {
  readonly startTime: number;
  readonly endTime = Date.now();
  constructor(
    start: number,
    private readonly assets: { name: string; size: number }[],
    private readonly warnings: string[],
    private readonly errors: string[] = [],
  ) {
    this.startTime = start;
  }
  hasErrors() {
    return this.errors.length > 0;
  }
  hasWarnings() {
    return this.warnings.length > 0;
  }
  toJson() {
    return {
      assets: this.assets,
      errors: this.errors.map((message) => ({ message })),
      warnings: this.warnings.map((message) => ({ message })),
      time: this.endTime - this.startTime,
    };
  }
  toString() {
    return this.assets
      .map((x) => x.name + ' ' + x.size + ' bytes')
      .concat(this.errors, this.warnings)
      .join('\n');
  }
}
type Callback = (e: Error | null, stats?: Stats) => void;

async function runCompiler(options: RspackOptions) {
  const start = Date.now();
  supported(options, [
    'context',
    'mode',
    'entry',
    'output',
    'target',
    'devtool',
    'externals',
    'optimization',
  ]);
  supported(options.output ?? {}, ['path', 'filename', 'module']);
  supported(options.optimization ?? {}, ['minimize']);
  if (options.mode && !['development', 'production', 'none'].includes(options.mode))
    throw new Error('Unsupported Worker mode');
  if (options.devtool && !['source-map', 'inline-source-map'].includes(options.devtool))
    throw new Error('Unsupported source map type');
  const cwd = resolve(options.context ?? process.cwd());
  const dir = resolve(cwd, options.output?.path ?? 'dist');
  const input = options.entry ?? './src/index.js';
  if (Array.isArray(input)) throw new TypeError('Expected one file per entry');
  const files =
    typeof input === 'string' ? { main: input } : (entries(input) as Record<string, string>);
  const target = options.target ?? 'web';
  if (!['node', 'web', 'webworker'].includes(target)) throw new Error('Unsupported Worker target');
  const filename = options.output?.filename ?? '[name].js';
  if (
    !filename.endsWith('.js') ||
    /\[/.test(filename.replace('[name]', '')) ||
    (!filename.includes('[name]') && Object.keys(files).length > 1)
  )
    throw new Error('Expected a .js output name or [name].js for multiple entries');
  const params = {
    ...((options.mode ?? 'production') === 'none'
      ? {}
      : { 'process.env.NODE_ENV': JSON.stringify(options.mode ?? 'production') }),
  };
  const result = await bundle({
    absWorkingDir: cwd,
    entryPoints: files,
    outdir: dir,
    entryNames: filename.slice(0, -3),
    write: false,
    bundle: true,
    logLevel: 'silent',
    platform: target === 'node' ? 'node' : 'browser',
    format: options.output?.module ? 'esm' : target === 'node' ? 'cjs' : 'iife',
    minify: options.optimization?.minimize ?? (options.mode ?? 'production') === 'production',
    external: strings(options.externals, 'externals'),
    define: params,
    sourcemap:
      options.devtool === 'inline-source-map' ? 'inline' : options.devtool ? 'linked' : false,
  });
  writeOutput(result.outputFiles, dir);
  return new Stats(
    start,
    result.outputFiles.map((f) => ({ name: relative(dir, f.path), size: f.contents.length })),
    result.warnings.map((w) => w.text),
  );
}

export class Compiler {
  private closed = false;
  private active?: Promise<Stats>;
  constructor(readonly options: RspackOptions) {}
  run(callback: Callback) {
    if (this.closed || this.active)
      return queueMicrotask(() => callback(new Error('Compiler is closed or busy')));
    const start = Date.now();
    this.active = runCompiler(this.options).catch((error) => {
      if (!Array.isArray(error?.errors)) throw error;
      return new Stats(
        start,
        [],
        error.warnings.map((e: { text: string }) => e.text),
        error.errors.map((e: { text: string }) => e.text),
      );
    });
    this.active.then(
      (stats) => {
        this.active = undefined;
        callback(null, stats);
      },
      (e) => {
        this.active = undefined;
        callback(e);
      },
    );
  }
  close(callback: (error?: Error | null) => void) {
    this.closed = true;
    const done = () => callback(null);
    if (this.active) this.active.then(done, done);
    else queueMicrotask(done);
  }
}
function create(options: RspackOptions, callback?: Callback) {
  const compiler = new Compiler(options);
  if (callback) compiler.run((error, stats) => compiler.close(() => callback(error, stats)));
  return compiler;
}
export const rspack = Object.assign(create, { rspack: create, webpack: create, Compiler });

interface ParcelOptions {
  entries: string | string[];
  projectRoot?: string;
  mode?: 'development' | 'production';
  defaultTargetOptions?: {
    distDir?: string;
    outputFormat?: 'esmodule' | 'commonjs' | 'global';
    shouldOptimize?: boolean;
    sourceMaps?: boolean;
    context?: string;
  };
  shouldDisableCache?: boolean;
  shouldContentHash?: boolean;
  shouldPatchConsole?: boolean;
}
export class BuildError extends Error {
  readonly diagnostics: { origin: string; message: string }[];
  constructor(error: Error) {
    super(error.message, { cause: error });
    this.name = 'BuildError';
    this.diagnostics = [{ origin: 'phinbel', message: error.message }];
  }
}

export class Parcel {
  constructor(private readonly options: ParcelOptions) {}
  async run() {
    const opts = this.options;
    supported(opts, [
      'entries',
      'projectRoot',
      'mode',
      'defaultTargetOptions',
      'shouldDisableCache',
      'shouldContentHash',
      'shouldPatchConsole',
    ]);
    disabled(opts, ['shouldContentHash', 'shouldPatchConsole']);
    const target = opts.defaultTargetOptions ?? {};
    supported(target, ['distDir', 'outputFormat', 'shouldOptimize', 'sourceMaps', 'context']);
    if (!['browser', 'node'].includes(target.context ?? 'browser'))
      throw new Error('Unsupported Parcel context');
    const entryPoints =
      typeof opts.entries === 'string' ? [opts.entries] : strings(opts.entries, 'entries');
    if (!entryPoints?.length) throw new Error('Expected Parcel entries');
    const start = Date.now();
    const root = resolve(opts.projectRoot ?? process.cwd());
    const outDir = resolve(root, target.distDir ?? 'dist');
    const node = target.context === 'node';
    const format = target.outputFormat ?? (node ? 'commonjs' : 'global');
    if (!['esmodule', 'commonjs', 'global'].includes(format))
      throw new Error('Unsupported Parcel format');
    try {
      const result = await bundle({
        absWorkingDir: root,
        entryPoints,
        outdir: outDir,
        bundle: true,
        write: false,
        metafile: true,
        format: format === 'esmodule' ? 'esm' : format === 'commonjs' ? 'cjs' : 'iife',
        minify: target.shouldOptimize ?? opts.mode === 'production',
        sourcemap: target.sourceMaps,
        platform: node ? 'node' : 'browser',
        logLevel: 'silent',
        define: { 'process.env.NODE_ENV': JSON.stringify(opts.mode ?? 'development') },
      });
      writeOutput(result.outputFiles, outDir);
      const buildTime = Date.now() - start;
      const changedAssets = new Map(
        Object.entries(result.metafile.inputs).map(([file, meta]) => {
          const filePath = resolve(root, file);
          return [
            filePath,
            { id: filePath, filePath, type: extname(file).slice(1), stats: { size: meta.bytes } },
          ] as const;
        }),
      );
      const bundles = result.outputFiles
        .filter((file) => !file.path.endsWith('.map'))
        .map((file) => {
          const meta = result.metafile.outputs[relative(root, file.path)];
          return {
            filePath: file.path,
            name: basename(file.path),
            type: extname(file.path).slice(1),
            stats: { size: file.contents.length, time: buildTime },
            getMainEntry: () =>
              meta?.entryPoint ? changedAssets.get(resolve(root, meta.entryPoint)) : null,
          };
        });
      return {
        type: 'buildSuccess',
        buildTime,
        changedAssets,
        bundleGraph: { getBundles: () => bundles },
      };
    } catch (e) {
      throw new BuildError(e as Error);
    }
  }
  async watch(): Promise<never> {
    throw new Error('Parcel watch mode requires a persistent host');
  }
}
export function createWorkerFarm(): never {
  throw new Error('Parcel worker farms require a persistent host');
}
