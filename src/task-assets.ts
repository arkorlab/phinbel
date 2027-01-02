import { readFileSync, realpathSync, statSync } from 'node:fs';
import { dirname, extname, join, resolve } from 'node:path';

import { transform, type PluginBuild } from 'esbuild';
import type { Node } from 'oxc-parser';

import type { Options } from './core.js';
import { adapterRequest, workerBaseURL } from './package-assets.js';
import { getRegistry, getSourceRules } from './registry.js';
import { visit, type SourceAnalysis } from './source-analysis.js';
import { taskRules } from './task-source.js';

const wrappers: Record<string, string> = {
  piscina: 'dist/esm-wrapper.mjs',
  threads: 'index.mjs',
  'jest-worker': 'build/index.mjs',
};

export function mentionsTasks(code: string) {
  return taskRules.some((r) => code.includes(r.name));
}

function imported(node: Node, scope: SourceAnalysis) {
  if (node.type === 'MemberExpression' && (node.computed || node.optional)) return;
  const prop =
    node.type === 'MemberExpression' && node.property.type === 'Identifier'
      ? node.property.name
      : undefined;
  const ref = node.type === 'MemberExpression' ? node.object : node;
  if (ref.type !== 'Identifier') return;
  const binding = scope.binding(ref);
  if (!binding || binding.written) return;
  const spec = binding.declaration;
  const decl = scope.parent(spec);
  if (decl?.type !== 'ImportDeclaration' || decl.importKind === 'type') return;
  const name = decl.source.value;
  if (spec.type === 'ImportDefaultSpecifier' || spec.type === 'ImportNamespaceSpecifier')
    return { name, method: prop ?? 'default' };
  if (
    spec.type === 'ImportSpecifier' &&
    spec.importKind !== 'type' &&
    !prop &&
    spec.imported.type === 'Identifier'
  )
    return { name, method: spec.imported.name };
}

function value(node: Node | undefined, scope: SourceAnalysis) {
  if (node?.type !== 'Identifier') return node;
  const binding = scope.binding(node);
  if (binding && !binding.written && binding.declaration.type === 'VariableDeclarator')
    return binding.declaration.init ?? undefined;
}

// Accept only a literal job path at the correct argument of a supported
// import. Other URLs, arbitrary source strings, aliases and dynamic names
// must not cause build-host filesystem reads.
type Job = { id: string; base?: Node };
function location(node: Node | undefined, scope: SourceAnalysis): Job | undefined {
  let arg = value(node, scope);
  let base;
  if (arg?.type === 'CallExpression' && !arg.optional) {
    const binding = imported(arg.callee, scope);
    if (
      !binding ||
      !['node:url', 'url'].includes(binding.name) ||
      binding.method !== 'fileURLToPath'
    )
      return;
    arg = value(arg.arguments[0], scope);
  }
  if (
    arg?.type === 'MemberExpression' &&
    !arg.computed &&
    !arg.optional &&
    arg.property.type === 'Identifier' &&
    ['href', 'pathname'].includes(arg.property.name)
  )
    arg = value(arg.object, scope);
  if (arg?.type === 'NewExpression') {
    const [relative, meta] = arg.arguments;
    if (
      arg.callee.type !== 'Identifier' ||
      arg.callee.name !== 'URL' ||
      !scope.free.has(arg.callee) ||
      arg.arguments.length !== 2 ||
      meta?.type !== 'MemberExpression' ||
      meta.computed ||
      meta.optional ||
      meta.object.type !== 'MetaProperty' ||
      meta.object.meta.name !== 'import' ||
      meta.property.type !== 'Identifier' ||
      meta.property.name !== 'url'
    )
      return;
    base = meta;
    arg = relative;
  }
  if (
    arg?.type === 'Literal' &&
    typeof arg.value === 'string' &&
    /^\.\/(?:[\w-]+\/)*[\w.-]+\.[cm]?[jt]s$/.test(arg.value)
  )
    return { id: arg.value, base };
}

function filename(options: Node | undefined, scope: SourceAnalysis) {
  const object = value(options, scope);
  if (object?.type !== 'ObjectExpression') return;
  for (const prop of object.properties) {
    if (
      prop.type === 'Property' &&
      prop.kind === 'init' &&
      !prop.method &&
      !prop.computed &&
      prop.key.type === 'Identifier' &&
      prop.key.name === 'filename'
    )
      return prop.value;
  }
}

// Use a distinct module for each job, so a free variable in the job cannot
// accidentally capture a local binding in the entry. Evaluating the bundle
// registers a factory; it never executes the task during a build or import.
type TaskModules = Map<string, { contents: string; resolveDir: string }>;
export function taskModules(build: PluginBuild, entry: string) {
  const modules: TaskModules = new Map();
  build.onStart(() => {
    modules.clear();
  });
  build.onResolve({ filter: /^phinbel:job\// }, ({ path, importer }) => {
    if (importer === resolve(entry) && modules.has(path)) return { path, namespace: 'phinbel-job' };
  });
  build.onLoad({ filter: /.*/, namespace: 'phinbel-job' }, ({ path }) => modules.get(path));
  return modules;
}

export async function taskLinks(
  build: PluginBuild,
  modules: TaskModules,
  options: Options,
  file: string,
  scope: SourceAnalysis,
) {
  const enabled = getSourceRules(getRegistry(options.registry));
  const allowed = taskRules.filter(
    (r) =>
      enabled.some((x) => x.name === r.name) &&
      !options.exclude?.includes(r.name) &&
      !Object.hasOwn(options.overrides ?? {}, r.name),
  );
  const jobs = new Map<string, Job[]>();
  const add = (name: string, arg: Node | undefined) => {
    const job = location(arg, scope);
    if (!job) return;
    if (!jobs.has(name)) jobs.set(name, []);
    jobs.get(name)!.push(job);
  };
  visit(scope.program, {
    NewExpression(node) {
      const from = imported(node.callee, scope);
      if (!from) return;
      const { name, method } = from;
      const args = node.arguments;
      if (
        ['piscina', 'tinypool', 'thread-stream'].includes(name) &&
        ['default', 'Piscina', 'Tinypool'].includes(method)
      )
        add(name, filename(args[0], scope));
      if (['bthreads', 'jest-worker', 'threads'].includes(name) && method === 'Worker')
        add(name, args[0]);
      if (name === 'poolifier' && ['FixedThreadPool', 'DynamicThreadPool'].includes(method))
        add(name, args[method === 'FixedThreadPool' ? 1 : 2]);
    },
    CallExpression(node) {
      if (node.optional) return;
      const from = imported(node.callee, scope);
      if (from?.name === 'worker-farm' && from.method === 'default')
        add(from.name, location(node.arguments[0], scope) ? node.arguments[0] : node.arguments[1]);
      if (from?.name === 'workerpool' && from.method === 'pool') add(from.name, node.arguments[0]);
      const obj = node.callee;
      if (
        obj.type === 'MemberExpression' &&
        !obj.computed &&
        !obj.optional &&
        obj.property.type === 'Identifier' &&
        obj.property.name === 'acquire'
      ) {
        const ctor = value(obj.object, scope);
        if (
          ctor?.type === 'NewExpression' &&
          imported(ctor.callee, scope)?.name === 'worker-threads-pool'
        )
          add('worker-threads-pool', node.arguments[0]);
      }
    },
  });
  const imports: string[] = [];
  const watchFiles = new Set<string>();
  const bases = new Map<Node, string>();
  const base = dirname(file);
  for (const [name, entries] of jobs) {
    const rule = allowed.find((r) => r.name === name);
    if (!rule) continue;
    const found = await build.resolve(name, {
      importer: file,
      resolveDir: base,
      kind: 'import-statement',
    });
    if (found.external || found.errors.length || found.namespace !== 'file' || found.suffix)
      continue;
    const entry = [...rule.entries, wrappers[name]].find(
      (p) => p && found.path.replaceAll('\\', '/').endsWith('/node_modules/' + name + '/' + p),
    );
    if (!entry) continue;
    const manifest = join(resolve(found.path, ...entry.split('/').map(() => '..')), 'package.json');
    let pkg;
    try {
      pkg = JSON.parse(readFileSync(manifest, 'utf8'));
    } catch {
      continue;
    }
    if (pkg.name !== name || !rule.versions.includes(pkg.version)) continue;
    for (const { id, base: urlBase } of entries) {
      const job = resolve(base, id);
      if (urlBase) bases.set(urlBase, job);
      if (watchFiles.has(job)) continue;
      const stat = statSync(job, { throwIfNoEntry: false });
      if (
        !stat?.isFile() ||
        stat.size > 2 * 1024 * 1024 ||
        realpathSync(job) !== join(realpathSync(base), id)
      )
        continue;
      const target = await build.resolve(id, {
        importer: file,
        resolveDir: base,
        kind: 'import-statement',
      });
      if (
        target.external ||
        target.errors.length ||
        target.namespace !== 'file' ||
        target.path !== job ||
        target.suffix
      )
        continue;
      options.onFinding?.({
        source: name,
        version: pkg.version,
        importer: file,
        resolved: job,
        action: 'replace',
        reason: 'Compile the linked job for cooperative execution inside the Worker.',
      });
      if (options.mode === 'audit') continue;
      const { code } = await transform(readFileSync(job, 'utf8'), {
        loader: extname(job).endsWith('ts') ? 'ts' : 'js',
        format: 'cjs',
        platform: 'node',
        target: 'es2023',
        sourcefile: id,
        define: { 'import.meta.url': '__phinbelURL' },
      });
      watchFiles.add(manifest);
      watchFiles.add(job);
      const key = 'phinbel:job/' + id.slice(2);
      modules.set(key, {
        resolveDir: base,
        contents:
          'import {link} from ' +
          adapterRequest(file, 'tasks/files.js') +
          ';\n' +
          'link(' +
          JSON.stringify(id) +
          ',' +
          workerBaseURL +
          ',function(module,exports,require,__filename,__dirname,__phinbelURL){\n' +
          code.replace(/^#![^\n]*/, '') +
          '\n});',
      });
      imports.push('import ' + JSON.stringify(key) + ';');
    }
  }
  // Several job calls may use the same URL binding. Change each base once,
  // and only after the corresponding file has actually been linked.
  const edits = [];
  for (const [node, job] of bases) {
    if (watchFiles.has(job)) edits.push({ start: node.start, end: node.end, value: workerBaseURL });
  }
  return { imports, watchFiles: [...watchFiles], edits };
}
