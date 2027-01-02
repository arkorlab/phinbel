import { adapterRequest } from './package-assets.js';

const sources: [string, string, string[]][] = [
  ['@babel/register', '8.1.8', ['lib/index.js']],
  ['esbuild-register', '3.6.0', ['dist/node.js']],
  ['@graphql-tools/code-file-loader', '9.1.4', ['esm/load-from-module.js']],
  ['require-from-string', '2.0.2', ['index.js']],
  ['require-all', '3.0.0', ['index.js']],
  ['require-directory', '2.1.1', ['index.js']],
  ['resolve-from', '5.0.0', ['index.js']],
  ['import-from', '4.0.0', ['index.js']],
  ['import-fresh', '4.0.1', ['index.js']],
  ['jiti', '2.7.0', ['lib/jiti.mjs', 'lib/jiti.cjs']],
  ['tsx', '4.23.18', ['dist/esm/api/index.mjs', 'dist/esm/api/index.cjs']],
];

export const moduleRules = sources.map(([name, version, entries]) => ({
  name,
  versions: [version],
  entries,
  needsNode: true,
  reason:
    name === 'resolve-from'
      ? 'Resolve module paths in the Worker filesystem.'
      : 'Load trusted modules in the Worker filesystem without Node loader hooks. Use trusted code only.',
}));

// Keep this opt-in by package and entry. An unrelated createRequire, import()
// or require expression must never become an interpreter entry point.
export function moduleSource(name: string, entry: string, file: string, code: string) {
  const path = adapterRequest(file, 'modules/load.js');
  const loader = 'require(' + path + ')';
  switch (name) {
    case '@babel/register': {
      if (
        !code.includes('export { register as default, revert };') ||
        !code.includes("import pirates from 'pirates';")
      )
        return code;
      return (
        'import {transformSync} from "@babel/core";import {babel,revert} from ' +
        adapterRequest(file, 'modules/register.js') +
        ';function register(opts){return babel(transformSync,opts)}Object.assign(register,{revert});export {register as default,revert};'
      );
    }
    case 'esbuild-register':
      if (
        !code.includes('function register(esbuildOptions = {})') ||
        !code.includes('exports.register = register;')
      )
        return code;
      return (
        'const {esbuild}=require(' +
        adapterRequest(file, 'modules/register.js') +
        ');const {transformSync}=require("esbuild");exports.register=opts=>esbuild(transformSync,opts);'
      );
    case 'resolve-from':
      return code
        .replace(
          "const Module = require('module');",
          () =>
            'const {resolveFile} = require(' + adapterRequest(file, 'modules/resolve.js') + ');',
        )
        .replace(
          /Module\._resolveFilename\(moduleId, \{[\s\S]*?\}\);/,
          'resolveFile(moduleId, fromFile);',
        );
    case 'require-directory':
      return code.replace(
        'obj = m.require(joined);',
        () => 'obj = ' + loader + '.requireDirectoryFile(m,joined);',
      );
    case 'require-all':
      if (!code.includes('resolve(require(filepath))')) return code;
      return code
        .replace(
          'var modules = {};',
          () =>
            'var modules = {};\n  var loadWorkerFile = ' +
            loader +
            '.localRequire(require("node:path").resolve(dirname,"index.js"));',
        )
        .replace(
          'resolve(require(filepath))',
          'resolve(loadWorkerFile(require("node:path").resolve(filepath)))',
        );
    case 'import-from':
      return code.replace(
        "const {createRequire} = require('module');",
        () => 'const createRequire = ' + loader + '.localRequire;',
      );
    case 'require-from-string':
      return code
        .replace("var Module = require('module');\nvar path = require('path');", '')
        .replace(
          /var paths = Module\._nodeModulePaths[\s\S]*?\breturn exports;/,
          () => 'return ' + loader + '.fromString(code, filename, opts);',
        );
    case '@graphql-tools/code-file-loader':
      if (!code.includes('const mod = await import(toImportSpecifier(filepath));')) return code;
      return code
        .replace(
          "import { toImportSpecifier } from './to-import-specifier.js';",
          () => 'import {importFile,readModule} from ' + path + ';',
        )
        .replace(
          'const mod = await import(toImportSpecifier(filepath));',
          'const mod = importFile(filepath,import.meta.url);',
        )
        .replace('const mod = require(filepath);', 'const mod = readModule(filepath);')
        .replaceAll(
          'const filepath = ensureFilepath(rawFilePath);',
          'const filepath = rawFilePath;',
        );
    case 'import-fresh':
      return code.includes('export default function createImportFresh(') &&
        code.includes('register({skipNodeModules:')
        ? 'export {createFresh as default} from ' + path + ';\n'
        : code;
    case 'jiti':
      if (
        !code.includes('function createJiti(id, opts = {})') ||
        !code.includes('../dist/jiti.cjs')
      )
        return code;
      return entry.endsWith('.mjs')
        ? 'export {createJiti,createJiti as default} from ' + path + ';\n'
        : 'module.exports=' + loader + '.createJiti; module.exports.createJiti=module.exports;\n';
    case 'tsx':
      if (!code.startsWith('#!/usr/bin/env node') || !code.includes('tsImport()')) return code;
      return entry.endsWith('.mjs')
        ? 'export {register,tsImport} from ' + path + ';\n'
        : 'const {register,tsImport}=' + loader + '; module.exports={register,tsImport};\n';
  }
  return code;
}
