import { dirname, extname, resolve } from 'node:path';

import { enableLookup, type Registered } from '../node/registration.js';
import { current, scope } from './hooks.cjs';
import { graph } from './load.js';
import { parentPath } from './resolve.js';

interface Hook {
  kind: string;
  find: (base: string | URL, id: string) => Registered | undefined;
}
const handlers = new WeakMap<object, Hook[]>();
function lookup(base: string | URL, id: string) {
  const key = current();
  if (!key) return;
  const local = handlers.get(key);
  if (!local) return;
  for (let i = local.length - 1; i >= 0; i--) {
    const match = local[i].find(base, id);
    if (match) return match;
  }
}

export function revert() {
  const key = scope();
  const list = handlers.get(key);
  if (list)
    handlers.set(
      key,
      list.filter((h) => h.kind !== 'babel'),
    );
}

type Pattern = RegExp | string | ((path: string) => boolean);
function matches(rules: Pattern | Pattern[], path: string) {
  return (Array.isArray(rules) ? rules : [rules]).some((rule) => {
    if (typeof rule === 'function') return rule(path);
    if (typeof rule === 'string') {
      const prefix = resolve(rule);
      return path === prefix || path.startsWith(prefix + '/');
    }
    if (rule instanceof RegExp) return new RegExp(rule.source, rule.flags).test(path);
    throw new TypeError('Expected a register filter');
  });
}
interface Filter {
  extensions: string[];
  only?: Pattern | Pattern[];
  ignore?: Pattern | Pattern[];
  skipPackages?: boolean;
}
function install(
  kind: string,
  options: Filter,
  compile: (source: string, filename: string) => string,
) {
  const key = scope();
  if (!Array.isArray(options.extensions)) throw new TypeError('Expected extensions to be an array');
  const extensions = options.extensions.slice();
  if (!extensions.length || extensions.some((x) => !/^\.[a-z0-9]+$/i.test(x) || x === '.node')) {
    throw new Error('Expected script extensions');
  }
  function accepts(path: string) {
    return (
      path.startsWith('/tmp/') &&
      extensions.includes(extname(path)) &&
      !(options.skipPackages && path.includes('/node_modules/')) &&
      (options.ignore === undefined || !matches(options.ignore, path)) &&
      (options.only === undefined || matches(options.only, path))
    );
  }
  const files = graph({
    extensions: [...new Set(['.js', '.json', ...extensions])],
    transform: ({ source, filename }) => ({
      code: accepts(filename) ? compile(source, filename) : source,
    }),
  });
  const hook: Hook = {
    kind,
    find(base, id) {
      const from = parentPath(base);
      if (!resolve(dirname(from), id).startsWith('/tmp/')) return;
      let path: string;
      try {
        path = files.resolver(id, from);
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === 'MODULE_NOT_FOUND') return;
        throw e;
      }
      if (!accepts(path)) return;
      return { path, load: () => files.load(path, from) };
    },
  };
  if (kind === 'babel') revert();
  const list = handlers.get(key) ?? [];
  list.push(hook);
  handlers.set(key, list);
  enableLookup(lookup);
  return {
    unregister() {
      if (scope() !== key) throw new Error('Cannot unregister across request spans');
      const active = handlers.get(key);
      if (active)
        handlers.set(
          key,
          active.filter((item) => item !== hook),
        );
    },
  };
}

interface BabelOptions {
  extensions?: string[];
  only?: Pattern | Pattern[];
  ignore?: Pattern | Pattern[];
  cache?: boolean;
  configFile?: boolean | string;
  babelrc?: boolean;
}
type Babel = (source: string, options: object) => { code?: string | null } | null;
export function babel(transform: Babel, options: BabelOptions = {}) {
  const {
    extensions = ['.js', '.jsx', '.es6', '.es', '.mjs', '.cjs'],
    only,
    ignore,
    cache,
    configFile,
    babelrc,
    ...rest
  } = options;
  if (cache || configFile || babelrc)
    throw new Error(
      'Babel register requires inline options, without disk caches or config loading',
    );
  install(
    'babel',
    { extensions, only, ignore, skipPackages: ignore === undefined },
    (source, filename) => {
      const result = transform(source, { ...rest, filename, configFile: false, babelrc: false });
      if (result === null) return source;
      if (typeof result.code !== 'string') throw new Error('Babel produced no JavaScript');
      return result.code;
    },
  );
}

type Esbuild = (source: string, options: object) => { code: string };
interface EsOptions {
  extensions?: string[];
  hookIgnoreNodeModules?: boolean;
  hookMatcher?: (path: string) => boolean;
}
export function esbuild(transform: Esbuild, options: EsOptions = {}) {
  const {
    extensions = ['.js', '.jsx', '.ts', '.tsx', '.mjs', '.mts', '.cts'],
    hookIgnoreNodeModules = true,
    hookMatcher,
    ...overrides
  } = options;
  return install(
    'esbuild',
    { extensions, skipPackages: hookIgnoreNodeModules, only: hookMatcher },
    (source, filename) => {
      const loader = extname(filename)
        .slice(1)
        .replace(/^[cm]([jt]s)$/, '$1');
      return transform(source, {
        loader,
        platform: 'node',
        target: 'es2022',
        ...overrides,
        sourcefile: filename,
        format: 'cjs',
      }).code;
    },
  );
}
