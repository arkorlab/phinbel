import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, extname, join, resolve } from 'node:path';

import type { Plugin } from 'esbuild';

import { callbackSource, type Edit } from './callback-source.js';
import type { Options } from './core.js';
import { adapterRequest, workerBaseURL } from './package-assets.js';
import { getRegistry, getSourceRules } from './registry.js';
import { mentionsTasks, taskLinks, taskModules } from './task-assets.js';

const resources = [
  ['@css-inline/css-inline-wasm', '1.0.3', 'index_bg.wasm'],
  ['vscode-oniguruma', '2.0.1', 'release/onig.wasm'],
  ['wa-sqlite', '1.0.0', 'dist/wa-sqlite.wasm'],
  ['tree-sitter-json', '0.24.8', 'tree-sitter-json.wasm', 'web-tree-sitter'],
];

// A Worker has no node_modules directory. For static, package-local Wasm
// URLs in a CLI entry, emit the same file as a URL and a module. esbuild
// de-duplicates the outputs. fs still reads the real bytes from /bundle.
export function workerURLs(entry: string, options: Options): Plugin {
  return {
    name: 'phinbel-worker-urls',
    setup(build) {
      const enabled = getSourceRules(getRegistry(options.registry));
      const assets = resources.filter(
        ([pkg, , , owner = pkg]) =>
          enabled.some((r) => r.name === owner) &&
          ![pkg, owner].some(
            (n) => options.exclude?.includes(n) || Object.hasOwn(options.overrides ?? {}, n),
          ),
      );
      const supportCallbacks =
        enabled.some((r) => r.name === 'deasync') &&
        !options.exclude?.includes('deasync') &&
        !Object.hasOwn(options.overrides ?? {}, 'deasync');
      if (!enabled.length || (!supportCallbacks && options.nodeCompat === false)) return;
      const modules = taskModules(build, entry);
      build.onLoad({ filter: /\.wasm$/, namespace: 'file' }, ({ path, suffix }) => {
        if (suffix === '?phinbel-url') return { contents: readFileSync(path), loader: 'file' };
      });
      build.onLoad({ filter: /\.[cm]?[jt]sx?$/, namespace: 'file' }, async ({ path, suffix }) => {
        if (suffix || path !== resolve(entry)) return;
        const code = readFileSync(path, 'utf8');
        const callbacks = supportCallbacks && code.includes('deasync');
        if (
          !callbacks &&
          (options.nodeCompat === false ||
            (!mentionsTasks(code) &&
              (!code.includes('import.meta') || !code.includes('.wasm') || !code.includes('URL'))))
        )
          return;
        const require = createRequire(import.meta.url);
        const { parse } = require('@babel/parser') as typeof import('@babel/parser');
        const { default: traverse } =
          require('@babel/traverse') as typeof import('@babel/traverse');
        const ext = extname(path).slice(1).replace(/^[cm]/, '');
        let ast;
        try {
          ast = parse(code, {
            sourceType: 'module',
            plugins: [
              ...(ext.startsWith('ts') ? ['typescript' as const] : []),
              ...(ext.endsWith('x') ? ['jsx' as const] : []),
            ],
          });
        } catch {
          return;
        }
        const urls: { start: number; end: number; id: string; variable: string; url: string }[] =
          [];
        let helper = '';
        traverse(ast, {
          Program(p) {
            helper = p.scope.generateUidIdentifier('assetURL').name;
          },
          NewExpression(p) {
            const { callee, arguments: args, start, end } = p.node;
            if (
              callee.type !== 'Identifier' ||
              callee.name !== 'URL' ||
              p.scope.hasBinding('URL', { noGlobals: true }) ||
              start == null ||
              end == null
            )
              return;
            const first = args[0],
              second = args[1];
            const meta = (v: typeof first, name: string) =>
              v?.type === 'MemberExpression' &&
              !v.computed &&
              v.object.type === 'MetaProperty' &&
              v.object.meta.name === 'import' &&
              v.property.type === 'Identifier' &&
              v.property.name === name;
            let id;
            if (
              args.length === 2 &&
              meta(second, 'url') &&
              first.type === 'StringLiteral' &&
              first.value.startsWith('./node_modules/')
            )
              id = first.value;
            if (
              args.length === 1 &&
              first.type === 'CallExpression' &&
              first.callee.type === 'MemberExpression' &&
              meta(first.callee, 'resolve') &&
              first.arguments.length === 1 &&
              first.arguments[0].type === 'StringLiteral'
            )
              id = first.arguments[0].value;
            if (id)
              urls.push({
                start,
                end,
                id,
                variable: p.scope.generateUidIdentifier('asset').name,
                url: p.scope.generateUidIdentifier('assetPath').name,
              });
          },
        });
        const imports: string[] = [];
        const changes: Edit[] = [];
        const watchFiles: string[] = [];
        if (callbacks) {
          const { edits, bindings } = callbackSource(ast);
          if (edits.length) {
            const found = await build.resolve('deasync', {
              resolveDir: dirname(path),
              importer: path,
              kind: 'import-statement',
            });
            if (
              !found.external &&
              !found.errors.length &&
              found.namespace === 'file' &&
              !found.suffix &&
              found.path.endsWith(join('node_modules', 'deasync', 'index.js'))
            ) {
              const manifest = join(dirname(found.path), 'package.json');
              watchFiles.push(manifest);
              const pkg = JSON.parse(readFileSync(manifest, 'utf8'));
              if (pkg.name === 'deasync' && pkg.version === '0.1.33' && pkg.main === 'index.js') {
                options.onFinding?.({
                  source: pkg.name,
                  version: pkg.version,
                  importer: path,
                  resolved: found.path,
                  action: 'replace',
                  reason:
                    'Await pending error-first callbacks in statically linked async entry functions. Other callers must settle immediately.',
                });
                if (options.mode !== 'audit') {
                  changes.push(...edits);
                  imports.push(
                    'import {' +
                      bindings.join(',') +
                      '} from ' +
                      adapterRequest(path, 'callback.js') +
                      ';',
                  );
                }
              }
            }
          }
        }
        const callbackImports = imports.length;
        for (const { id, variable, start, end, url } of urls) {
          if (options.nodeCompat === false) break;
          const row = assets.find(
            ([name, , file]) => name + '/' + file === id.replace(/^\.\/node_modules\//, ''),
          );
          if (!row) continue;
          const [name, version, file] = row;
          const found = await build.resolve(id, {
            resolveDir: dirname(path),
            importer: path,
            kind: 'import-statement',
          });
          if (found.external || found.errors.length || found.namespace !== 'file' || found.suffix)
            continue;
          const root = resolve(found.path, ...file.split('/').map(() => '..'));
          if (join(root, file) !== found.path) continue;
          let pkg;
          try {
            pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
          } catch {
            continue;
          }
          if (pkg.name !== name || pkg.version !== version) continue;
          options.onFinding?.({
            source: name,
            version,
            importer: path,
            resolved: found.path,
            action: 'replace',
            reason: 'Bundle the static Wasm URL with its compiled Worker module.',
          });
          if (options.mode === 'audit') continue;
          imports.push(
            'import ' + variable + ' from ' + JSON.stringify(id) + ';',
            'import ' + url + ' from ' + JSON.stringify(id + '?phinbel-url') + ';',
          );
          changes.push({
            start,
            end,
            value: helper + '(' + url + ',' + workerBaseURL + ',' + variable + ')',
          });
        }
        const jobs =
          options.nodeCompat === false
            ? { imports: [], watchFiles: [], edits: [] }
            : await taskLinks(build, modules, options, path, ast);
        if (!imports.length && !jobs.imports.length) return;
        if (imports.length > callbackImports)
          imports.unshift(
            'import {assetURL as ' +
              helper +
              '} from ' +
              adapterRequest(path, 'wasm-binary.js') +
              ';',
          );
        imports.push(...jobs.imports);
        changes.push(...jobs.edits);
        let result = code;
        for (const { start, end, value } of changes.sort(
          (a, b) => b.start - a.start || b.end - a.end,
        )) {
          result = result.slice(0, start) + value + result.slice(end);
        }
        const at = ast.program.directives.at(-1)?.end ?? ast.program.interpreter?.end ?? 0;
        return {
          contents: result.slice(0, at) + '\n' + imports.join('\n') + '\n' + result.slice(at),
          watchFiles: [...watchFiles, ...jobs.watchFiles],
          loader: ext as 'js' | 'ts' | 'jsx' | 'tsx',
        };
      });
    },
  };
}
