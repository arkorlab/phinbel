import { createHash } from 'node:crypto';

import { packageAssets } from './package-assets.js';

const files: [string, string, string | string[], string, boolean][] = [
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
