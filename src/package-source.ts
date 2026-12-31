import { packageAssets } from './package-assets.js';
import { wasmRules, wasmSource } from './wasm-source.js';

type Row = [string, string | string[], string | string[], string, boolean?];
const files: Row[] = [
  [
    'libheif-js',
    '1.23.7',
    'libheif/libheif.js',
    'Use the bundled JavaScript decoder without a Node.js installation path.',
    true,
  ],
  [
    '@keyv/sqlite',
    '6.2.0',
    ['dist/index.mjs', 'dist/index.cjs'],
    'Select the installed better-sqlite3 driver in Workers.',
    true,
  ],
  [
    '@libsql/client',
    ['0.8.1', '0.17.4', '0.18.0'],
    ['lib-esm/web.js', 'lib-cjs/web.js'],
    'Delegate local file URLs to the installed SQLite transport and retain the web client for remote URLs.',
    true,
  ],
  [
    'lz4',
    '0.6.5',
    ['build/lz4.js', 'lib/static.js'],
    'Select the installed JavaScript LZ4 block implementation and checksum helpers.',
    true,
  ],
  [
    'swig-templates',
    '2.0.3',
    'lib/utils.js',
    'Preserve read-only properties when extending compiled functions in strict modules.',
  ],
  [
    '@redocly/openapi-core',
    '1.34.25',
    'lib/config/config-resolvers.js',
    'Check the Worker filesystem for local plugins.',
    true,
  ],
  [
    'ts-jest',
    '29.4.16',
    ['dist/legacy/config/config-set.js', 'dist/utils/importer.js'],
    'Bundle the transformer cache digest and TypeScript compiler at build time.',
    true,
  ],
  [
    'prettier',
    '3.10.3',
    ['standalone.mjs', 'standalone.js'],
    'Supply the bundled parsers to the standalone formatter without dynamic plugin discovery.',
  ],
  ['gif-encoder-2', '1.0.5', 'src/LZWEncoder.js', 'Keep LZW scan positions local to each encoder.'],
  ['gifencoder', '2.0.1', 'lib/LZWEncoder.js', 'Keep LZW scan positions local to each encoder.'],
  ['dbf', '0.1.4', 'src/structure.js', 'Keep the DBF write offset local to each conversion.'],
  ['hamlet', '0.3.3', 'hamlet.js', 'Use the template function’s own name in strict modules.'],
  [
    'parquetjs-lite',
    '0.8.7',
    'gen-nodejs/parquet_types.js',
    'Declare the local generated Thrift constructors in strict modules.',
  ],
  ['tail-stream', '0.3.4', 'index.js', 'Export the stream API without an implicit global.', true],
  [
    'jison',
    '0.4.18',
    'lib/util/set.js',
    'Retain the mixin function names using configurable descriptors.',
  ],
  [
    'art-template',
    '4.13.4',
    'index.js',
    'Keep the template API without registering Node.js extension hooks.',
  ],
  [
    'enhanced-resolve',
    '5.27.3',
    'lib/util/graceful-fs-browser.js',
    'Make the default resolver use the Worker filesystem.',
    true,
  ],
  [
    'gpt-3-encoder',
    '1.1.4',
    'Encoder.js',
    'Bundle the package’s vocabulary and encoder table at build time.',
  ],
  ['i18n', '0.15.4', 'i18n.js', 'Allow static catalogs without a Node.js module directory.', true],
  [
    'jimp-compact',
    '0.16.1-2',
    'dist/jimp.cjs',
    'Resolve optional resources relative to the Worker bundle.',
    true,
  ],
  [
    'jsdom',
    '31.3.0',
    'lib/jsdom/living/xhr/XMLHttpRequest-impl.js',
    'Defer the unsupported synchronous XHR worker until requested.',
    true,
  ],
  [
    'jsonc-parser',
    '2.2.1',
    'lib/umd/main.js',
    'Load the bundled ES module instead of invoking the UMD dynamic require.',
  ],
  ['pg-format', '1.0.4', 'lib/index.js', 'Bundle the SQL reserved words with the formatter.'],
  [
    'protobufjs',
    ['7.6.6', '8.8.1'],
    'src/util/fs.js',
    'Load local protocol definitions from the Worker filesystem.',
    true,
  ],
  [
    'sequelize',
    '6.37.8',
    'lib/dialects/abstract/connection-manager.js',
    'Statically resolve the installed PostgreSQL driver.',
    true,
  ],
  [
    'stylus',
    '0.64.0',
    ['lib/renderer.js', 'lib/visitor/evaluator.js'],
    'Bundle the built-in Stylus functions with the evaluator.',
    true,
  ],
  [
    'svg-captcha',
    '1.4.0',
    'lib/option-manager.js',
    'Read the included OpenType font from the bundle.',
    true,
  ],
  [
    'text-to-svg',
    '3.1.5',
    'build/src/index.js',
    'Read the default OpenType font from the bundle.',
    true,
  ],
  [
    'ts-node',
    '10.9.2',
    ['dist/configuration.js', 'dist/index.js'],
    'Resolve the TypeScript compiler without a runtime module lookup.',
    true,
  ],
  [
    'write-file-atomic',
    ['5.0.1', '6.0.0', '8.0.0'],
    'lib/index.js',
    'Use a stable module identifier for temporary file names in the Worker filesystem.',
    true,
  ],
  [
    'typescript',
    ['5.9.3', '6.0.3'],
    'lib/typescript.js',
    'Use the Worker’s Node system modules for TypeScript instead of empty browser shims.',
    true,
  ],
  [
    '@ts-morph/common',
    '0.30.0',
    'dist/typescript.js',
    'Use the Worker’s Node system modules for TypeScript instead of empty browser shims.',
    true,
  ],
];
export const packageRules = [
  ...wasmRules,
  ...files.map(([name, versions, entries, reason, needsNode = false]) => ({
    name,
    versions: typeof versions === 'string' ? [versions] : versions,
    entries: typeof entries === 'string' ? [entries] : entries,
    reason,
    needsNode,
  })),
];

export function packageSource(
  name: string,
  entry: string,
  file: string,
  code: string,
  track?: (file: string) => void,
) {
  if (wasmRules.some((row) => row.name === name && row.entries.includes(entry)))
    return wasmSource(name, entry, file, code, track);
  const assets = packageAssets(file, entry, track);
  const bundled = '/bundle/node_modules/' + name + '/' + entry;
  switch (name) {
    case 'libheif-js':
      return code.replace('Y8=__dirname+"/"', 'Y8="./"');
    case '@keyv/sqlite': {
      const start = code.indexOf('case "node:sqlite": {');
      const end = code.indexOf('default: throw new Error(', start);
      if (start < 0 || end < start || !code.slice(start, end).includes('case "bun:sqlite": {'))
        return code;
      return (
        code.slice(0, start) +
        code
          .slice(end)
          .replace(
            'const candidates = typeof Bun !== "undefined" ? ["bun:sqlite", "better-sqlite3"] : ["node:sqlite", "better-sqlite3"];',
            'const candidates = ["better-sqlite3"];',
          )
      );
    }
    case '@libsql/client': {
      const first = 'function _createClient(config) {\n    if (config.scheme === "ws"';
      if (!code.includes(first)) return code;
      const esm = entry.startsWith('lib-esm/');
      return (
        (esm ? 'import { _createClient as phinbelLocal } from "./sqlite3.js";\n' : '') +
        code.replace(
          first,
          'function _createClient(config) {\n    if (config.scheme === "file") return ' +
            (esm ? 'phinbelLocal' : 'require("./sqlite3.js")._createClient') +
            '(config);\n    if (config.scheme === "ws"',
        )
      );
    }
    case 'lz4':
      if (entry === 'build/lz4.js')
        return code.startsWith('require=(function(){')
          ? "module.exports = require('../lib/lz4.js');"
          : code;
      return code.replace(
        "exports.utils = require('./utils')",
        "exports.utils = require('./utils-js')",
      );
    case 'swig-templates':
      return code.replace(
        'if (obj.hasOwnProperty(key)) {\n        target[key] = obj[key]',
        'if (obj.hasOwnProperty(key) && Object.getOwnPropertyDescriptor(target, key)?.writable !== false) {\n        target[key] = obj[key]',
      );
    case '@redocly/openapi-core':
      return code.replace('const fs_1 = require("fs");', 'const fs_1 = require("node:fs");');
    case 'ts-jest':
      if (entry === 'dist/utils/importer.js')
        return code
          .replace(
            'let requireModule = (mod) => require(mod);',
            'let requireModule = (mod) => mod === "typescript" ? require("typescript") : require(mod);',
          )
          .replace(
            'let resolveModule = (mod) => require.resolve(mod, { paths: [process.cwd(), __dirname] });',
            'let resolveModule = (mod) => { if (mod === "typescript") return mod; throw new Error("Cannot dynamically resolve " + mod + " in a Worker"); };',
          );
      return code.replace(
        "(0, fs_1.readFileSync)((0, path_1.resolve)(__dirname, '../../../.ts-jest-digest'), 'utf8')",
        () => assets.text('.ts-jest-digest'),
      );
    case 'prettier': {
      // Include the actual parser modules before caller-provided plugins so
      // custom printers and parsers retain precedence.
      const arg = entry.endsWith('.mjs') ? 'o' : 'u';
      const original = 'plugins:Array.isArray(' + arg + ')?' + arg + ':Object.values(' + arg + ')';
      if (!code.includes(original) || !code.includes('function Fe(t,e=1){return async(...r)=>'))
        return code;
      const plugins = [
        'estree',
        'babel',
        'typescript',
        'acorn',
        'angular',
        'flow',
        'glimmer',
        'graphql',
        'html',
        'markdown',
        'meriyah',
        'postcss',
        'yaml',
      ];
      const imports = plugins.map((plugin, i) =>
        entry.endsWith('.mjs')
          ? 'import * as phinbelPlugin' + i + ' from "./plugins/' + plugin + '.mjs";'
          : 'const phinbelPlugin' + i + ' = require("./plugins/' + plugin + '.js");',
      );
      return (
        imports.join('\n') +
        '\n' +
        code.replace(
          original,
          'plugins:[' +
            plugins.map((_, i) => 'phinbelPlugin' + i).join(',') +
            ',...(' +
            original.slice(8) +
            ')]',
        )
      );
    }
    case 'gifencoder':
    case 'gif-encoder-2':
      return code.replace(
        /function LZWEncoder\(width, height, pixels, colorDepth\) \{(?!\n  var remaining)/,
        '$&\n  var remaining, curPixel, n_bits;',
      );
    case 'dbf':
      return code.replace(
        /^(\s*)offset = fieldDescLength \+ 32;/m,
        '$1var offset = fieldDescLength + 32;',
      );
    case 'hamlet':
      return code.replace('var me = arguments.callee;', 'var me = template;');
    case 'parquetjs-lite':
      return code.replace(/^([A-Za-z]\w*) = module\.exports\.\1 = function\(/gm, 'var $&');
    case 'tail-stream':
      return code.replace('module.exports = ts = {', 'module.exports = {');
    case 'jison':
      return code.replaceAll(
        'setMixin[e].name = e;',
        'Object.defineProperty(setMixin[e], "name", {value:e, configurable:true});',
      );
    case 'art-template': {
      const hook =
        "const extension = require('./lib/extension');\n\ntemplate.extension = extension;\nrequire.extensions[template.defaults.extname] = extension;";
      return code.replace(
        hook,
        'template.extension = function () { throw new Error("art-template cannot register module extensions in a Worker"); };',
      );
    }
    case 'enhanced-resolve':
      if (!code.includes('enhanced-resolve: no default file system is available in the browser.'))
        return code;
      return 'module.exports = require("node:fs");\n';
    case 'gpt-3-encoder': {
      const loader =
        "const fs = require('fs')\nconst path = require('path');\n\n" +
        "const encoder = JSON.parse(fs.readFileSync(path.join(__dirname, './encoder.json')));\n" +
        "const bpe_file = fs.readFileSync(path.join(__dirname, './vocab.bpe'), 'utf-8');";
      return code.replace(
        loader,
        () =>
          "const encoder = require('./encoder.json');\nconst bpe_file = " +
          assets.text('vocab.bpe') +
          ';',
      );
    }
    case 'i18n':
      return code.replace("path.join(__dirname, 'locales')", "'/bundle/node_modules/i18n/locales'");
    case 'jimp-compact':
      return code
        .replace('""' + '.concat(__dirname,"/../")', '"/bundle/node_modules/jimp-compact/"')
        .replace(
          '__nccwpck_require__.ab=__dirname+"/"',
          '__nccwpck_require__.ab="/bundle/node_modules/jimp-compact/dist/"',
        );
    case 'jsdom': {
      const worker = 'const syncWorkerFile = require.resolve("./xhr-sync-worker.js");';
      if (!code.includes(worker)) return code;
      return code
        .replace(worker, '')
        .replace(
          'syncWorker = new Worker(syncWorkerFile);',
          'throw new Error("Synchronous XMLHttpRequest requires a separate worker thread");',
        );
    }
    case 'jsonc-parser':
      return code.includes('var v = factory(require, exports);') &&
        code.includes('require("./impl/parser")')
        ? 'module.exports = require("../esm/main.js");\n'
        : code;
    case 'pg-format':
      return code.replace("require(__dirname + '/reserved.js')", "require('./reserved.js')");
    case 'protobufjs':
      return code.replace('require(/* webpackIgnore: true */ "fs")', 'require("node:fs")');
    case 'sequelize':
      return code.replace(
        'return require(moduleName);',
        'if (moduleName === "pg") return require("pg");\n      throw new Error("Provide dialectModule for " + moduleName + " in Workers");',
      );
    case 'stylus':
      if (entry === 'lib/renderer.js')
        return code.replace("join(__dirname, 'functions/index.styl')", "'stylus:builtins'");
      return code.replace(
        'this.imports.forEach(function (file) {',
        (match) =>
          'const builtins=' +
          assets.text('lib/functions/index.styl') +
          ';\n' +
          'this.imports.forEach(function (file, index) {\n' +
          '  if (index === 0 && file === "stylus:builtins") {\n' +
          '    const parser = new (require("../parser"))(builtins, {filename:"functions/index.styl"});\n' +
          '    imports.push(...parser.parse().nodes);\n    return;\n  }',
      );
    case 'svg-captcha':
      return code.replace(
        /const fontPath = path\.join\(__dirname, '\.\.\/fonts\/Comismsh\.ttf'\);\s*const font = opentype\.loadSync\(fontPath\);/,
        () => 'const font = opentype.parse(' + assets.bytes('fonts/Comismsh.ttf') + ');',
      );
    case 'text-to-svg': {
      const path = "var DEFAULT_FONT = require('path').join(__dirname, '../fonts/ipag.ttf');";
      if (!code.includes(path) || !code.includes('return new TextToSVG(opentype.loadSync(file));'))
        return code;
      return code
        .replace(path, 'var DEFAULT_FONT = Symbol("default font");')
        .replace(
          'return new TextToSVG(opentype.loadSync(file));',
          () =>
            'return new TextToSVG(file === DEFAULT_FONT ? opentype.parse(' +
            assets.bytes('build/fonts/ipag.ttf', 7 * 1024 * 1024) +
            ') : opentype.loadSync(file));',
        );
    }
    case 'ts-node':
      if (entry === 'dist/index.js')
        return code.replace(
          '    installSourceMapSupport();\n    function installSourceMapSupport() {',
          '    function installSourceMapSupport() {\n        throw new Error("ts-node source map installation requires Node.js module hooks");',
        );
      return code
        .replace(
          "const compiler = projectLocalResolveHelper(name || 'typescript', true);",
          "const compiler = !name || name === 'typescript' ? 'typescript' : projectLocalResolveHelper(name, true);",
        )
        .replace(
          'return (0, util_1.attemptRequireWithV8CompileCache)(require, compiler);',
          'if (compiler === "typescript") return require("typescript");\n    throw new Error("ts-node needs a statically bundled TypeScript compiler");',
        );
    case 'write-file-atomic':
      return code.replace(/(MurmurHash3|\.update)\(__filename\)/, '$1("' + bundled + '")');
    case 'typescript':
    case '@ts-morph/common': {
      // Keep the compiler's own sys implementation. Its browser field disables
      // bare built-ins even when the runtime provides nodejs_compat.
      const path =
        'const executingFilePath = __filename.endsWith("sys.js") ? _path.join(_path.dirname(__dirname), "__fake__.js") : __filename;';
      if (!code.includes(path) || !code.includes('const _os = require("os");')) return code;
      return code
        .replace(path, 'const executingFilePath = ' + JSON.stringify(bundled) + ';')
        .replace('swapCase(__filename)', 'swapCase(' + JSON.stringify(bundled) + ')')
        .replace(/require\("(fs|path|os|crypto)"\)/g, 'require("node:$1")');
    }
    default:
      return code;
  }
}
