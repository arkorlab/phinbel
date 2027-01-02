import host from 'node:module';
import path from 'node:path';

import { invalid } from '../validation.js';
import { unimplemented } from './common.js';
import { lookupPackageJSON, lookupPaths } from './package-json.js';
import { registered } from './registration.js';
import { SourceMap as PortableSourceMap } from './source-map.js';
import { strip } from './strip-types.js';

// Workerd accepts even unknown node: URLs and omits prefix-only names from
// builtinModules. A runtime with Node's stricter check keeps its own list.
const prefixOnly = ['node:ffi', 'node:sea', 'node:sqlite', 'node:test', 'node:test/reporters'];
const acceptsUnknown = /* @__PURE__ */ host.isBuiltin('node:__phinbel_unknown__');
export const builtinModules = acceptsUnknown
  ? /* @__PURE__ */ Array.from(new Set([...host.builtinModules, ...prefixOnly]))
  : host.builtinModules;
function known(id: string) {
  return (
    typeof id === 'string' &&
    (builtinModules.includes(id) ||
      (id.startsWith('node:') &&
        !id.startsWith('node:node:') &&
        builtinModules.includes(id.slice(5))))
  );
}
export const isBuiltin = acceptsUnknown ? known : host.isBuiltin;

export function createRequire(base: string | URL) {
  const load = host.createRequire(base);
  if (typeof load.resolve === 'function') return load;
  function resolve(id: string) {
    if (typeof id !== 'string') throw invalid('id must be a string');
    if (isBuiltin(id)) return id;
    const match = registered(base, id);
    if (match) return match.path;
    throw Object.assign(new Error("Cannot find module '" + id + "'"), { code: 'MODULE_NOT_FOUND' });
  }
  resolve.paths = (id: string) => {
    if (typeof id !== 'string') throw invalid('id must be a string');
    return isBuiltin(id) ? null : lookupPaths(base, id);
  };

  const require = (id: string) => {
    const match = registered(base, id);
    if (match) return match.load();
    const value = load(id);
    if (!isBuiltin(id)) return value;
    // Older compatibility dates return an ESM namespace for a built-in.
    // Only unwrap a default that is the host's actual CommonJS binding.
    const key = id.startsWith('node:') ? id : 'node:' + id;
    return value?.default !== undefined &&
      value.default === globalThis.process?.getBuiltinModule?.(key)
      ? value.default
      : value;
  };
  const bindings = host as typeof host & {
    _cache: NodeJS.Require['cache'];
    _extensions: NodeJS.Require['extensions'];
  };
  return Object.assign(require, {
    resolve,
    main: load.main,
    cache: bindings._cache,
    extensions: bindings._extensions,
  });
}

export function findPackageJSON(specifier: string | URL, base?: string | URL) {
  if (host.findPackageJSON) {
    try {
      return host.findPackageJSON(specifier, base);
    } catch (error) {
      if (!unimplemented(error)) throw error;
    }
  }
  return lookupPackageJSON(specifier, base);
}

export function stripTypeScriptTypes(code: string, options?: Parameters<typeof strip>[1]) {
  if (host.stripTypeScriptTypes) {
    try {
      return host.stripTypeScriptTypes(
        code,
        options as Parameters<typeof host.stripTypeScriptTypes>[1],
      );
    } catch (error) {
      if (!unimplemented(error)) throw error;
    }
  }
  return strip(code, options);
}

function sourceMapClass() {
  if (host.SourceMap) {
    try {
      new host.SourceMap({
        version: 3,
        file: '',
        sources: [],
        names: [],
        mappings: '',
        sourcesContent: [],
        sourceRoot: '',
      });
      return host.SourceMap;
    } catch (error) {
      if (!unimplemented(error)) throw error;
    }
  }
  return PortableSourceMap;
}
export const SourceMap = /* @__PURE__ */ sourceMapClass();

export function findSourceMap(filename: string) {
  try {
    return host.findSourceMap?.(filename);
  } catch (error) {
    if (!unimplemented(error)) throw error;
    // Workers do not maintain a registry of loaded source maps.
    return undefined;
  }
}

// The default export is callable/constructible and contains its own Module
// reference. Preserve the host's statics and prototype without mutating it.
function extend() {
  const extra = {
    isBuiltin,
    builtinModules,
    createRequire,
    findPackageJSON,
    findSourceMap,
    SourceMap,
    stripTypeScriptTypes,
  };
  const result: typeof host = new Proxy(host, {
    get(target, key, receiver) {
      if (key === 'Module') return result;
      return Object.hasOwn(extra, key)
        ? extra[key as keyof typeof extra]
        : Reflect.get(target, key, receiver);
    },
    construct(target, args, newTarget) {
      try {
        return Reflect.construct(target, args, newTarget);
      } catch (error) {
        if (!unimplemented(error)) throw error;
      }
      const [id = '', parent] = args;
      const entry = Object.create(newTarget.prototype);
      Object.assign(entry, {
        id,
        path: path.dirname(id),
        parent,
        exports: {},
        filename: null,
        loaded: false,
        children: [],
        require(name: string) {
          return createRequire(this.filename || (path.isAbsolute(id) ? id : '/index.js'))(name);
        },
      });
      parent?.children?.push(entry);
      return entry;
    },
  });
  return result;
}

export const Module = /* @__PURE__ */ extend();
export default Module;
