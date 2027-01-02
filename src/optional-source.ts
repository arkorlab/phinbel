import { createRequire } from 'node:module';

// These packages statically name optional peers, drivers or plugins in
// feature-specific branches. Retain installed dependencies, including aliases,
// and defer failures for missing ones until the calling branch is used.
const entries: [string, string[], string, string][] = [
  ['eslint', ['10.17.0', '9.39.5'], 'lib/config/config-loader.js', 'jiti jiti/package.json'],
  ['@nestjs/common', ['12.8.0'], 'pipes/validation.pipe.js', 'class-validator class-transformer'],
  ['@nestjs/common', ['12.8.0'], 'serializer/class-serializer.interceptor.js', 'class-transformer'],
  [
    '@nestjs/core',
    ['12.8.0'],
    'nest-application.js',
    '@nestjs/microservices @nestjs/websockets/socket-module.js @nestjs/microservices/microservices-module.js',
  ],
  ['@nestjs/core', ['12.8.0'], 'nest-factory.js', '@nestjs/microservices'],
  ['@parcel/core', ['2.16.4'], 'lib/dumpGraphToGraphViz.js', 'graphviz/lib/deps/graph tempy'],
  [
    '@sequelize/core',
    ['7.0.0-alpha.48'],
    'lib/sequelize.internals.js',
    '@sequelize/mariadb @sequelize/mssql @sequelize/mysql @sequelize/sqlite3 @sequelize/db2-ibmi @sequelize/db2 @sequelize/snowflake @sequelize/oracle @sequelize/postgres',
  ],
  ['@mapbox/node-pre-gyp', ['2.0.3'], 'lib/mock/http.js', 'nock'],
  ['@mapbox/node-pre-gyp', ['2.0.3'], 'lib/mock/s3.js', 'mock-aws-s3'],
  ['@mapbox/node-pre-gyp', ['2.0.3'], 'lib/util/s3_setup.js', 'aws-sdk'],
  ['knex', ['0.21.21'], 'lib/dialects/mssql/index.js', 'mssql/package.json'],
  [
    'eslint-plugin-import',
    ['2.32.0'],
    'lib/rules/no-unused-modules.js',
    'eslint/lib/util/glob-util',
  ],
  ['knex', ['3.3.0'], 'lib/dialects/mariadb/index.js', 'mariadb/callback'],
  ['cosmiconfig', ['9.0.2'], 'dist/loaders.js', 'typescript'],
  [
    'oxfmt',
    ['0.85.0'],
    'dist/dist-Bk4Rj4I_.js',
    '@prettier/plugin-oxc @prettier/plugin-hermes prettier-plugin-marko @zackad/prettier-plugin-twig @prettier/plugin-pug @shopify/prettier-plugin-liquid',
  ],
  [
    'prettier-plugin-tailwindcss',
    ['0.8.1'],
    'dist/index.mjs',
    '@prettier/plugin-oxc @prettier/plugin-hermes prettier-plugin-astro prettier-plugin-svelte prettier-plugin-marko @zackad/prettier-plugin-twig @prettier/plugin-pug @shopify/prettier-plugin-liquid',
  ],
  ['routing-controllers', ['0.11.3'], 'esm2015/driver/express/ExpressDriver.js', 'cors'],
  ['routing-controllers', ['0.11.3'], 'esm2015/driver/koa/KoaDriver.js', '@koa/cors'],
  ['svelte-preprocess', ['6.0.6'], 'dist/modules/language.js', 'sugarss'],
  ['svelte-preprocess', ['6.0.6'], 'dist/transformers/babel.js', '@babel/core'],
  ['svelte-preprocess', ['6.0.6'], 'dist/transformers/coffeescript.js', 'coffeescript'],
  ['svelte-preprocess', ['6.0.6'], 'dist/transformers/globalStyle.js', 'postcss'],
  ['svelte-preprocess', ['6.0.6'], 'dist/transformers/less.js', 'less'],
  ['svelte-preprocess', ['6.0.6'], 'dist/transformers/postcss.js', 'postcss'],
  ['svelte-preprocess', ['6.0.6'], 'dist/transformers/pug.js', 'pug'],
  ['svelte-preprocess', ['6.0.6'], 'dist/transformers/scss.js', 'sass'],
  ['svelte-preprocess', ['6.0.6'], 'dist/transformers/stylus.js', 'stylus'],
  ['@biomejs/js-api', ['6.0.0'], 'dist/index.js', '@biomejs/wasm-bundler @biomejs/wasm-web'],
  ['tsdown', ['0.23.13'], 'dist/build-32e6c631.mjs', '@tsdown/css'],
  ['mkdist', ['2.4.1'], 'dist/shared/mkdist.C0vF8Kdr.mjs', 'vue/compiler-sfc sass vue-tsc'],
  ['unzipper', ['0.12.5'], 'lib/Open/index.js', '@aws-sdk/client-s3'],
  ['vite', ['8.4.6'], 'dist/node/chunks/node.js', 'esbuild @vitejs/devtools/config'],
  ['vitest', ['5.1.2'], 'dist/chunks/index.6pLw0FLK.js', '@vitest/ui'],
  [
    'minimizer-webpack-plugin',
    ['5.16.3'],
    'dist/utils.js',
    'cssnano/package.json sharp @napi-rs/image svgo',
  ],
];

export const optionalRules = entries.map(([name, versions, entry, peers]) => ({
  name,
  versions,
  entries: [entry],
  needsNode: true,
  peers: peers.split(' '),
  reason: 'Keep unused optional dependencies out of Worker builds when absent.',
}));

const require = createRequire(import.meta.url);
const mark = '/* phinbel: optional dependency */';

export function optionalSource(code: string, peers: readonly string[]) {
  if (code.includes(mark)) return code;
  const { parse } = require('@babel/parser') as typeof import('@babel/parser');
  const { default: traverse } = require('@babel/traverse') as typeof import('@babel/traverse');
  let tree;
  try {
    tree = parse(code, {
      sourceType: 'unambiguous',
      allowReturnOutsideFunction: true,
      createImportExpressions: false,
    });
  } catch {
    return code;
  }
  const edits: { start: number; end: number; value: string }[] = [];
  traverse(tree, {
    CallExpression(path) {
      const { callee, arguments: args, start, end } = path.node;
      if (
        start == null ||
        end == null ||
        args.length !== 1 ||
        args[0].type !== 'StringLiteral' ||
        !peers.includes(args[0].value)
      )
        return;
      const dynamic = callee.type === 'Import';
      if (
        !dynamic &&
        (callee.type !== 'Identifier' ||
          callee.name !== 'require' ||
          path.scope.hasBinding('require', { noGlobals: true }))
      )
        return;
      const request = code.slice(start, end);
      // esbuild and other bundlers recognize guarded requests. Do not
      // suppress an error thrown by a peer that actually was installed.
      const value = dynamic
        ? '(' + mark + request + '.catch(error=>{throw error}))'
        : '(()=>{' + mark + 'try{return ' + request + '}catch(error){throw error}})()';
      edits.push({ start, end, value });
    },
  });
  for (const { start, end, value } of edits.toReversed())
    code = code.slice(0, start) + value + code.slice(end);
  return code;
}
