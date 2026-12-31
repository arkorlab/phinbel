import { createHash } from 'node:crypto';

import { adapterRequest, packageAssets } from './package-assets.js';

const files: [string, string, string | string[], string, boolean][] = [
  [
    '@parcel/workers',
    '2.16.4',
    [
      'lib/Handle.js',
      'lib/WorkerFarm.js',
      'lib/child.js',
      'lib/threads/ThreadsChild.js',
      'lib/threads/ThreadsWorker.js',
      'lib/process/ProcessChild.js',
      'lib/process/ProcessWorker.js',
      'lib/web/WebChild.js',
      'lib/web/WebWorker.js',
    ],
    'Reference the Parcel serializer directly so a filesystem import does not bundle a compiler.',
    true,
  ],
  [
    '@parcel/core',
    '2.16.4',
    'lib/Parcel.js',
    'Use esbuild Wasm for one-shot JS/TS builds and expose basic bundle metadata. No Parcel plugins, watch mode or worker farm.',
    true,
  ],
  [
    '@parcel/fs',
    '2.16.4',
    'lib/index.js',
    'Use the original serializer without loading an entire build pipeline for NodeFS.',
    true,
  ],
  [
    '@vercel/ncc',
    '0.45.1',
    'dist/ncc/index.js',
    'Build local JS and TypeScript entries in memory with esbuild Wasm. No watch, native cache, or executable assets.',
    true,
  ],
  [
    'tsdown',
    '0.23.13',
    'dist/index.mjs',
    'Bundle explicit JS or TS entries with esbuild Wasm. Single builds only, without declarations, cleaning, or Rolldown plugins.',
    true,
  ],
  [
    '@rspack/core',
    '2.3.7',
    'dist/index.js',
    'Run one-shot JavaScript builds with esbuild Wasm. Only the basic Compiler API is available, without plugins, loaders or watching.',
    true,
  ],
  [
    '@pandacss/config',
    '1.12.3',
    ['dist/index.js', 'dist/index.mjs'],
    'Load trusted local JS and TypeScript configs in a private module graph without require.extensions or invoking esbuild.',
    true,
  ],
  [
    '@parcel/utils',
    '2.16.4',
    'lib/index.js',
    'Resolve the path constant of the bundled open helper without requiring a CommonJS directory global.',
    true,
  ],
  [
    '@parcel/rust',
    '2.16.4',
    ['src/browser.js', 'lib/browser.js', 'index.js'],
    'Use XXH3 and the Worker filesystem for Parcel package discovery and IDs. Native transformers and worker farms are unavailable.',
    true,
  ],
  [
    '@marko/compiler',
    '5.47.2',
    ['dist/chunk-project.js', 'dist/config.js'],
    'Use the request filesystem and statically include the installed Marko translator.',
    true,
  ],
  [
    'protobufjs-cli',
    '2.7.1',
    ['pbjs.js', 'util.js'],
    'Link the built-in protobuf.js code generators and text wrappers at bundle time.',
    true,
  ],
  [
    'babel-jest',
    '30.5.2',
    'build/index.js',
    'Link Jest Babel presets and fingerprint the transformer at build time instead of reading its source in a Worker.',
    true,
  ],
  [
    'babel-preset-jest',
    '30.5.0',
    'index.js',
    'Link the hoisting and syntax plugins without resolving runtime files.',
    true,
  ],
  [
    'babel-preset-current-node-syntax',
    '1.2.0',
    'src/index.js',
    'Use static syntax plugins for modern V8 without evaluating syntax probes.',
    true,
  ],
];

export const toolRules = files.map(([name, version, entries, reason, needsNode]) => ({
  name,
  versions: [version],
  entries: typeof entries === 'string' ? [entries] : entries,
  reason,
  needsNode,
}));

export function buildToolSource(
  name: string,
  entry: string,
  file: string,
  code: string,
  track?: (file: string) => void,
) {
  const assets = packageAssets(file, entry, track);
  switch (name) {
    case '@parcel/workers':
      return code.replace('require("@parcel/core")', 'require("@parcel/core/lib/serializer")');
    case '@parcel/core':
      return code.includes('exports.default = Parcel;') &&
        code.includes('function createWorkerFarm(options')
        ? 'Object.defineProperty(exports,"__esModule",{value:true});const {Parcel,BuildError,createWorkerFarm}=require(' +
            adapterRequest(file, 'compilers/bundles.js') +
            ');' +
            'Object.assign(exports,{default:Parcel,BuildError,createWorkerFarm,INTERNAL_TRANSFORM:Symbol("internal_transform"),INTERNAL_RESOLVE:Symbol("internal_resolve")});'
        : code;
    case '@parcel/fs': {
      // The embedded graceful-fs patches process.cwd, fs.close and
      // fs.closeSync isolate-wide. Use workerd's own virtual FS directly.
      const start = code.indexOf('var $07c33d31980d7367$exports = {};');
      const end = code.indexOf('var $1041b1cd4648cf09$exports = {};');
      if (start < 0 || end <= start || !code.includes('var $5X5qb$fs = require("fs");'))
        return code;
      return (
        code
          .slice(0, start)
          .replace('require("@parcel/core");', 'require("@parcel/core/lib/serializer");') +
        'var $07c33d31980d7367$exports = $5X5qb$fs;\n' +
        code.slice(end)
      );
    }
    case '@vercel/ncc':
      return code.includes("const source = readFileSync(basename + '.cache.js', 'utf-8');")
        ? 'module.exports=require(' + adapterRequest(file, 'compilers/bundles.js') + ').ncc;'
        : code;
    case 'tsdown':
      return code.includes('export { Rolldown, build, buildWithConfigs,') &&
        code.includes('from "./package-7ae45ad1.mjs"')
        ? 'export {version} from "./package-7ae45ad1.mjs";export {build,defineConfig} from ' +
            adapterRequest(file, 'compilers/bundles.js') +
            ';'
        : code;
    case '@rspack/core':
      return code.includes('src_fn.rspack = src_fn') && code.includes('process.env.RSPACK_BINDING')
        ? 'export {rspack as default, rspack as webpack, rspack, Compiler} from ' +
            adapterRequest(file, 'compilers/bundles.js') +
            ';'
        : code;
    case '@pandacss/config': {
      const start = code.indexOf('var ModuleInternals = ');
      const end = code.indexOf('// src/find-config.ts');
      if (start < 0 || end <= start || !code.includes('async function bundleNRequire('))
        return code;
      const request = adapterRequest(file, 'modules/panda.js');
      return (
        code
          .slice(0, start)
          .replace(
            'import { build } from "esbuild";',
            'import {bundleNRequire} from ' + request + ';',
          )
          .replace(
            'var import_esbuild = require("esbuild");',
            'var {bundleNRequire}=require(' + request + ');',
          ) + code.slice(end)
      );
    }
    case '@parcel/utils':
      return code.replace(
        'resolve(__dirname, "../../../../node_modules/open")',
        'resolve("/bundle/node_modules/open")',
      );
    case '@parcel/rust': {
      if (
        entry === 'index.js'
          ? !code.includes('nativeBinding')
          : !code.includes("require('napi-wasm')")
      )
        return code;
      return (
        'module.exports={...require(' +
        adapterRequest(file, 'compilers/parcel.js') +
        '),...require(' +
        (entry === 'index.js' ? '"./lib/utils.js"' : '"../lib/utils.js"') +
        ')};'
      );
    }
    case '@marko/compiler':
      return code
        .replace('require("fs")', 'require("node:fs")')
        .replace('require("module")', 'require("node:module")')
        .replace(
          'function tryLoadTranslator(requested, from) {\n\tif (typeof requested',
          'function tryLoadTranslator(requested, from) {\n\tif (requested==="marko/translator") { try {return require("marko/translator");}catch(error){if(error.code!=="MODULE_NOT_FOUND")throw error;} }\n\tif (typeof requested',
        );
    case 'protobufjs-cli': {
      if (entry === 'pbjs.js') {
        const targets = [
          'json',
          'json-module',
          'proto',
          'proto2',
          'proto3',
          'static',
          'static-module',
        ];
        return code
          .replace(
            'util.requireAll("./targets")',
            '{' +
              targets.map((t) => '"' + t + '":require("./targets/' + t + '.js")').join(',') +
              '}',
          )
          .replace(
            'paths.push(path.relative(process.cwd(), path.join(__dirname, "../protobufjs")) || ".");',
            '',
          );
      }
      const begin = code.indexOf('var wrap;\n    try {');
      const end = code.indexOf('    wrap = wrap.replace(');
      if (begin < 0 || end <= begin || !code.includes('path.join(__dirname, "wrappers"'))
        return code;
      const templates = Object.fromEntries(
        ['amd', 'closure', 'commonjs', 'default', 'es6', 'esm'].map((name) => [
          name,
          assets.read('wrappers/' + name + '.js').toString('utf8'),
        ]),
      );
      return (
        code.slice(0, begin) +
        'var templates=' +
        JSON.stringify(templates) +
        ';\n' +
        '    var wrap=Object.hasOwn(templates,name)?templates[name]:fs.readFileSync(path.resolve(process.cwd(),name),"utf8");\n' +
        code.slice(end)
      );
    }
    case 'babel-jest': {
      const self = 'fs().readFileSync(__filename)';
      if (!code.includes(self)) return code;
      return code
        .replace(self, JSON.stringify(createHash('sha256').update(code).digest('hex')))
        .replace("require.resolve('babel-preset-jest')", "require('babel-preset-jest')")
        .replace(
          "require.resolve('babel-plugin-istanbul')",
          "require('babel-plugin-istanbul').default",
        );
    }
    case 'babel-preset-jest':
      return code.replaceAll('require.resolve(', 'require(');
    case 'babel-preset-current-node-syntax': {
      const start = code.indexOf('function works(test) {');
      const end = code.indexOf('const babel7OnlyPlugins = ');
      if (start < 0 || end <= start) return code;
      const plugins = [
        'object-rest-spread',
        'async-generators',
        'optional-catch-binding',
        'json-strings',
        'bigint',
        'optional-chaining',
        'nullish-coalescing-operator',
        'numeric-separator',
        'logical-assignment-operators',
        'class-properties',
        'private-property-in-object',
        'class-static-block',
      ];
      return (
        code.slice(0, start) +
        'function getPluginsList(tests){const modules={' +
        plugins
          .map((name) => '"' + name + '":require("@babel/plugin-syntax-' + name + '").default')
          .join(',') +
        '};return Object.keys(tests).map(key=>modules[key]);}\n' +
        code
          .slice(end)
          .replace(/require\.resolve\(("@babel\/plugin-syntax-[^"]+")\)/g, 'require($1).default')
      );
    }

    default:
      return code;
  }
}
