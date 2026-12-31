import path = require('node:path');
import type { NapiResolveOptions } from 'oxc-resolver';

interface PluginOptions {
  namedExports?: boolean;
  minify?: boolean;
  stringify?: boolean | string;
  resolveOptions?: {
    extensions?: string[];
    mainFields?: string[];
    conditions?: string[];
    preferRelative?: boolean;
    preserveSymlinks?: boolean;
    root?: string;
  };
}

interface Builtin {
  __name: string;
  options?: PluginOptions;
}

const prefix = '\0@oxc-project+runtime@0.164.0/helpers/esm/';

function runtime() {
  const files = require('../portable/oxc-helpers.cjs') as Record<string, string>;
  return {
    resolveId(source: string, importer?: string) {
      const key =
        source.startsWith('./') && importer?.startsWith(prefix)
          ? source.slice(2)
          : source.match(/^@oxc-project\/runtime\/helpers\/(?:esm\/)?([\w$]+(?:\.js)?)$/)?.[1];
      if (!key) return null;
      const name = key.endsWith('.js') ? key : key + '.js';
      return Object.hasOwn(files, name) ? { id: prefix + name } : null;
    },
    load(id: string) {
      if (!id.startsWith(prefix)) return null;
      const name = id.slice(prefix.length);
      return Object.hasOwn(files, name) ? { code: files[name] } : null;
    },
  };
}

function json(options: PluginOptions) {
  const { dataToEsm } = require('@rollup/pluginutils') as typeof import('@rollup/pluginutils');
  return {
    transform(source: string, id: string) {
      if (!/\.json(?:$|\?)/i.test(id) || /[?&](raw|url|worker)(?:&|=|$)/.test(id)) return null;
      const value = JSON.parse(source.replace(/^\uFEFF/, ''));
      return {
        code: dataToEsm(value, {
          namedExports: options.namedExports !== false,
          preferConst: true,
          compact: options.minify,
        }),
        map: null,
      };
    },
  };
}

function resolver(options: PluginOptions) {
  const opts = options.resolveOptions ?? {};
  const settings: NapiResolveOptions = {
    mainFields: opts.mainFields,
    conditionNames: opts.conditions,
    extensions: opts.extensions,
    preferRelative: opts.preferRelative,
    symlinks: !opts.preserveSymlinks,
  };
  return {
    resolveId(id: string, importer?: string) {
      if (id.startsWith('\0') || /^[a-z]+:/i.test(id)) return null;
      const { ResolverFactory } = require('oxc-resolver') as typeof import('oxc-resolver');
      const api = new ResolverFactory(settings);
      const base = importer ? path.dirname(importer) : (opts.root ?? process.cwd());
      const result = api.sync(base, id);
      return result.path ? { id: result.path } : null;
    },
  };
}

// Rolldown enumerates callable hooks and asks for their order while
// creating the configuration. Defer actual file access to resolveId.
class CallablePlugin {
  #pre = false;
  constructor({ __name, options = {} }: Builtin) {
    switch (__name) {
      case 'builtin:oxc-runtime':
        this.#pre = true;
        Object.assign(this, runtime());
        break;
      case 'builtin:vite-json':
        Object.assign(this, json(options));
        break;
      case 'builtin:vite-resolve':
        Object.assign(this, resolver(options));
        break;
      default:
        throw new Error('Rolldown native plugin ' + __name + ' is unavailable in Workers');
    }
  }
  getOrder(key: string) {
    return this.#pre && (key === 'resolveId' || key === 'load') ? 'pre' : null;
  }
}
export = CallablePlugin;
