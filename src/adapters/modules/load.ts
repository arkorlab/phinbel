import { readFileSync } from 'node:fs';
import { isBuiltin } from 'node:module';
import { dirname, extname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

import { transform, type Transform } from 'sucrase';

import { compile, compileWith } from '../generated.js';
import { lookupPaths } from '../node/package-json.js';
import { parentPath, resolveFile, scriptExtensions } from './resolve.js';

interface Options {
  // Private bindings supplied only to a trusted task's module graph.
  bindings?: Record<string, unknown>;
  globals?: Record<string, unknown>;
  typescript?: boolean;
  onImport?: (url: string) => void;
  transform?: (input: { source: string; filename: string }) => { code: string };
  alias?: Record<string, string>;
  extensions?: string[];
  prependPaths?: string[];
  appendPaths?: string[];
}
interface Entry {
  id: string;
  filename: string;
  path: string;
  loaded: boolean;
  paths: string[];
  exports: any;
  children: Entry[];
  parent?: Entry;
  require?: (id: string) => unknown;
}

function transformSource(source: string, filename: string, opts: Options) {
  if (opts.transform) return opts.transform({ source, filename }).code;
  const transforms: Transform[] = ['imports'];
  if (opts.typescript && /\.[mc]?tsx?$/.test(filename)) transforms.push('typescript');
  if (opts.typescript && /\.[jt]sx$/.test(filename)) transforms.push('jsx');
  return transform(source, { filePath: filename, transforms, disableESTransforms: true }).code;
}

function namespace(value: any) {
  if (value?.__esModule) return value;
  return Object.assign(Object.create(null), value, { default: value, 'module.exports': value });
}

// Like the source packages, this API runs trusted application code. Never
// invoke it as a generic fallback for arbitrary dynamic imports. In particular
// the cache belongs to one module graph, not the Worker isolate: two requests
// can have different /tmp files with exactly the same path.
export function graph(opts: Options) {
  const cache: Record<string, Entry> = Object.create(null);
  const exts = opts.extensions ?? (opts.typescript ? scriptExtensions : undefined);

  function resolver(id: string, parent: string, paths?: string[]) {
    for (const [key, target] of Object.entries(opts.alias ?? {})) {
      if (id === key || id.startsWith(key + '/')) {
        id = target + id.slice(key.length);
        break;
      }
    }
    return resolveFile(id, parent, exts, paths);
  }

  function load(id: string, from: string, parent?: Entry): any {
    if (opts.bindings && Object.hasOwn(opts.bindings, id)) return opts.bindings[id];
    const filename = resolver(id, from, parent?.paths);
    if (isBuiltin(filename)) {
      const binding = process.getBuiltinModule(filename);
      if (binding !== undefined) return binding;
      throw Object.assign(new Error('Unknown built-in module: ' + filename), {
        code: 'ERR_UNKNOWN_BUILTIN_MODULE',
      });
    }
    const previous = cache[filename];
    if (previous) return previous.exports;
    if (extname(filename) === '.node')
      throw new Error('Native add-ons cannot be loaded in a Worker');
    opts.onImport?.(pathToFileURL(filename).href);
    return evaluate(readFileSync(filename, 'utf8'), filename, parent);
  }

  function evaluate(source: string, filename: string, parent?: Entry): any {
    const paths = [
      ...(opts.prependPaths ?? []),
      ...lookupPaths(filename),
      ...(opts.appendPaths ?? []),
    ];
    const entry: Entry = {
      id: filename,
      filename,
      path: dirname(filename),
      loaded: false,
      paths,
      exports: {},
      parent,
      children: [],
    };
    cache[filename] = entry;
    parent?.children.push(entry);
    try {
      const text = source.replace(/^\uFEFF/, '').replace(/^#![^\n]*/, '');
      if (extname(filename) === '.json') entry.exports = JSON.parse(text);
      else {
        const require = Object.assign((id: string) => load(id, filename, entry), {
          cache,
          resolve: Object.assign((id: string) => resolver(id, filename, paths), {
            paths: (id: string) => (isBuiltin(id) ? null : lookupPaths(filename, id)),
          }),
        });
        entry.require = require;
        const body = transformSource(text, filename, opts);
        const build = opts.globals ? compileWith.bind(null, opts.globals) : compile;
        build('exports', 'require', 'module', '__filename', '__dirname', body).call(
          entry.exports,
          entry.exports,
          require,
          entry,
          filename,
          entry.path,
        );
      }
      entry.loaded = true;
      return entry.exports;
    } catch (error) {
      delete cache[filename];
      if (parent) parent.children.splice(parent.children.indexOf(entry), 1);
      throw error;
    }
  }
  return { load, evaluate, cache, resolver };
}

export function fromString(source: string, filename: string, options: Options) {
  return graph(options).evaluate(source, resolve(filename || 'index.js'));
}

export function localRequire(base: string | URL) {
  const from = parentPath(base);
  const { load } = graph({});
  return (id: string) => load(id, from);
}

export function readModule(id: string, from = join(process.cwd(), 'index.js')) {
  return graph({}).load(id, from);
}

export function importFile(id: string, base: string | URL, opts: Options = {}) {
  return namespace(graph(opts).load(id, parentPath(base)));
}

export function requireDirectoryFile(parent: NodeJS.Module, id: string) {
  // Keep custom require functions, bundled dependencies and JSON imports.
  try {
    return parent.require(id);
  } catch (error) {
    const e = error as NodeJS.ErrnoException;
    if (e.code !== 'MODULE_NOT_FOUND' && !e.message?.startsWith('Module not found:')) throw error;
    return readModule(id, parent.filename);
  }
}

export function createFresh(parent: string | URL, options?: { skipNodeModules?: boolean }) {
  const base = parentPath(parent);
  // Deliberately do not store package state globally across Worker requests.
  if (options?.skipNodeModules)
    throw new Error('import-fresh skipNodeModules requires Node.js module hooks');
  return async (id: string, opts?: { importAttributes?: Record<string, string> }) => {
    const type = opts?.importAttributes?.type;
    if (type !== undefined && (type !== 'json' || !id.endsWith('.json')))
      throw new TypeError('Unsupported import attributes for ' + id);
    return importFile(id, base);
  };
}

type TsOptions = { parentURL: string; onImport?: Options['onImport']; tsconfig?: string | false };
export async function tsImport(id: string, options: TsOptions | string) {
  const opts = typeof options === 'string' ? { parentURL: options } : options;
  if (!opts?.parentURL) throw new TypeError('tsImport requires the parent URL');
  if (opts.tsconfig) throw new Error('tsx requires explicit import paths in a Worker');
  return importFile(id, opts.parentURL, { typescript: true, onImport: opts.onImport });
}

export function register(opts?: Omit<TsOptions, 'parentURL'> & { namespace?: string }) {
  if (!opts?.namespace)
    throw new Error(
      'Global tsx registration requires Node.js module hooks. Use tsImport or a namespace.',
    );
  let active = true;
  const unregister = async () => {
    active = false;
  };
  return Object.assign(unregister, {
    unregister,
    async import(id: string, parentURL: string) {
      if (!active) throw new Error('Unregistered tsx namespace');
      return tsImport(id, { ...opts, parentURL });
    },
  });
}

interface JitiOptions extends Options {
  moduleCache?: boolean;
  interopDefault?: boolean;
  virtualModules?: Record<string, unknown>;
}
type ResolveOptions = { parentURL?: string; try?: boolean; default?: boolean };

export function createJiti(id: string | URL, options: JitiOptions = {}) {
  const opts = { ...options, typescript: true };
  const base = parentPath(id);
  const shared = graph(opts);
  function resolveId(name: string, options?: ResolveOptions | string) {
    const args = typeof options === 'string' ? { parentURL: options } : options;
    try {
      return shared.resolver(name, args?.parentURL ? parentPath(args.parentURL) : base);
    } catch (e) {
      if (!args?.try) throw e;
    }
  }
  function load(name: string, args?: ResolveOptions) {
    if (opts.virtualModules && Object.hasOwn(opts.virtualModules, name))
      return opts.virtualModules[name];
    try {
      const current = opts.moduleCache === false ? graph(opts) : shared;
      return current.load(name, args?.parentURL ? parentPath(args.parentURL) : base);
    } catch (e) {
      if (!args?.try) throw e;
    }
  }
  return Object.assign(load, {
    options,
    cache: shared.cache,
    resolve: Object.assign(resolveId, { paths: (name: string) => lookupPaths(base, name) }),
    esmResolve(name: string, options?: ResolveOptions | string) {
      const path = resolveId(name, options);
      return path === undefined || isBuiltin(path) ? path : pathToFileURL(path).href;
    },
    async import(name: string, options?: ResolveOptions) {
      const result = load(name, options);
      return options?.default ? (result?.default ?? result) : result;
    },
    evalModule(source: string, options?: { filename: string }) {
      return shared.evaluate(
        source,
        options?.filename ? resolve(dirname(base), options.filename) : base,
      );
    },
    transform({ source, filename = base }: { source: string; filename?: string }) {
      return transformSource(source, filename, opts);
    },
  });
}
