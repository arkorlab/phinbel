#!/usr/bin/env node
import { existsSync, readFileSync } from 'node:fs';
import { builtinModules, isBuiltin } from 'node:module';
import { relative, resolve } from 'node:path';
import { parseArgs } from 'node:util';

import { build, formatMessagesSync, type Message, type Metafile, type Plugin } from 'esbuild';

import { loadOptions } from './config.js';
import type { Finding } from './core.js';
import { browserProbe, moduleExportsNamespace } from './esbuild-browser.js';
import { defaultRegistry, defineRegistry } from './registry.js';
import { workerURLs } from './worker-urls.js';
import { filesystem, workerTarget } from './wrangler.js';

const help = `Phinbel for Cloudflare Workers

  phinbel check [entry] [--strict] [options]
  phinbel build <entry> --outfile <file> [--strict] [options]
  phinbel add [--dry-run] [--package-manager name] [options]

check   Trace reachable imports with esbuild without executing or writing the app.
        Defaults to src/index or index (.ts, .js, .mts, .mjs, .tsx, .jsx, .cts, .cjs).
build   Bundle a Worker as an ES module with compatible replacements.
add     Save packages needed by configured replacements in dependencies.

check and build infer Node support from local Worker settings, Wrangler
commands or generated runtime types. Set nodeCompat to override detection.

  -o, --outfile <file>   Output file for build
  -c, --config <file>    Config file (defaults to phinbel.config.ts or phinbel.json)
      --registry <value> Override the compatibility registry for this command.
                         Use a JSON file path, default (built-in) or none (disabled).
      --strict           Fail on known unsupported dependencies
      --dry-run          Preview add without running the package manager
      --package-manager  Override detection for add (pnpm, npm, yarn or bun)
                         Defaults to pnpm if no manager is detected.
      --json             Emit a JSON report
  -h, --help             Print this help
  -v, --version          Print the installed version

Exit status: 0 success, 1 check, build or add failed, 2 usage or config error.`;

function defaultEntry() {
  for (const stem of ['src/index', 'index']) {
    for (const extension of ['ts', 'js', 'mts', 'mjs', 'tsx', 'jsx', 'cts', 'cjs']) {
      const path = stem + '.' + extension;
      if (existsSync(path)) return path;
    }
  }
  throw new Error('No default entry found. Pass a file, e.g. phinbel check src/worker.ts');
}

// An external require() in an ES module becomes a dynamic require shim that
// cannot run on Workers. Bridge static CommonJS calls with a real ESM import.
const workerBuiltins = (nodeCompat = true, fs = nodeCompat): Plugin => ({
  name: 'phinbel-worker-builtins',
  setup(ctx) {
    const unavailable = (id: string) =>
      nodeCompat
        ? `${id} requires the Worker filesystem. Enable nodejs_compat with compatibility date 2025-09-15 or later, or enable_nodejs_fs_module.`
        : `${id} is unavailable with nodeCompat: false. Enable nodejs_compat and set nodeCompat to true, or use a browser shim.`;
    // Keep ordinary package imports in esbuild even with the CLI's second
    // plugin installed. Runtime URLs may expose modules unknown to Node.
    const bare = builtinModules.filter((name) => !name.startsWith('node:')).join('|');
    const filter = new RegExp('^((node|cloudflare|workerd):|(' + bare + ')$)');
    ctx.onResolve({ filter }, async ({ path, pluginData, ...context }) => {
      if (pluginData === browserProbe) return;
      let id = path;
      if (!/^(node|cloudflare|workerd):/.test(path)) {
        if (!isBuiltin(path)) return;
        // Let esbuild retain installed shims and browser-field mappings,
        // including modules disabled with false. Only fall back on a miss.
        const browser = await ctx.resolve(path, { ...context, pluginData: browserProbe });
        if (!browser.errors.length) return;
        id = 'node:' + path;
      }
      if ((!nodeCompat && id.startsWith('node:')) || (!fs && filesystem(id))) {
        // Preserve optional dependencies: throw only if a guarded call runs.
        if (context.kind === 'require-call' || context.kind === 'dynamic-import')
          return { path: id, namespace: 'phinbel-unavailable' };
        return { errors: [{ text: unavailable(id) }] };
      }
      return context.kind === 'require-call'
        ? { path: id, namespace: 'phinbel-builtin' }
        : { path: id, external: true };
    });
    ctx.onLoad({ filter: /.*/, namespace: 'phinbel-unavailable' }, ({ path }) => ({
      contents: `throw Object.assign(new Error(${JSON.stringify(unavailable(path))}), { code: 'MODULE_NOT_FOUND' })`,
    }));
    ctx.onLoad({ filter: /.*/, namespace: 'phinbel-builtin' }, ({ path }) => {
      // Workers modules expose named exports. Node's default is its CommonJS API.
      const binding = path.startsWith('node:') ? 'value' : '* as value';
      return { contents: `import ${binding} from ${JSON.stringify(path)}; module.exports = value` };
    });
  },
});

type Parents = Map<string, string | undefined>;

type Graph = Map<string, string[]>;

// A rejected build has no metafile. Record all resolved edges on the
// in-memory retry, even when esbuild fails to load the child module.
function recordImports(graph: Graph): Plugin {
  return {
    name: 'phinbel-diagnostic-trails',
    setup(ctx) {
      const probe = Symbol('phinbel-trace');
      ctx.onResolve({ filter: /.*/ }, async ({ path, pluginData, ...context }) => {
        // Skip nested resolver probes from this plugin, Phinbel and workerBuiltins.
        if (pluginData !== undefined) return;
        const result = await ctx.resolve(path, { ...context, pluginData: probe });
        if (
          (result.namespace === 'file' || result.namespace === moduleExportsNamespace) &&
          !result.external &&
          result.path
        ) {
          const children = graph.get(context.importer) ?? [];
          children.push(result.path);
          graph.set(context.importer, children);
        }
        return result;
      });
    },
  };
}

// esbuild resolves siblings concurrently. Choose one stable shortest path
// per input, including in failed builds and graphs with shared dependencies.
function shortestPaths(root: string, graph: Graph): Parents {
  const parents: Parents = new Map([[root, undefined]]);
  for (const path of parents.keys()) {
    for (const child of graph.get(path)?.sort() ?? []) {
      if (!parents.has(child)) parents.set(child, path);
    }
  }
  return parents;
}

function bundleParents(meta: Metafile, entry: string): Parents {
  const entryPoint = Object.values(meta.outputs).find((output) => output.entryPoint)?.entryPoint;
  const graph: Graph = new Map();
  // The CommonJS proxy has the same absolute path as its ESM entry. Keep
  // the original file just once in both successful and retried traces.
  const proxy = moduleExportsNamespace + ':';
  for (const [path, info] of Object.entries(meta.inputs)) {
    if (path.startsWith(proxy)) continue;
    graph.set(
      resolve(path),
      info.imports
        .filter((edge) => !edge.external)
        .map(({ path }) => resolve(path.startsWith(proxy) ? path.slice(proxy.length) : path)),
    );
  }
  return shortestPaths(resolve(entryPoint ?? entry), graph);
}

function traces(parents: Parents) {
  return (finding: Finding) => {
    const trail: string[] = [];
    let path: string | undefined = resolve(finding.importer);
    while (path !== undefined) {
      trail.push(relative(process.cwd(), path));
      path = parents.get(path);
    }
    return { ...finding, trail: trail.reverse() };
  };
}

function message(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

function readRegistry(value: string) {
  if (value === 'default') return defaultRegistry;
  if (value === 'none') return false;
  const path = resolve(value);
  try {
    return defineRegistry(JSON.parse(readFileSync(path, 'utf8')));
  } catch (error) {
    throw new Error('Invalid registry ' + path + ': ' + message(error));
  }
}

function format(messages: Message[], kind: 'error' | 'warning') {
  return formatMessagesSync(messages, { kind, color: false }).map((text) => text.trim());
}

async function main() {
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: {
      config: { type: 'string', short: 'c' },
      registry: { type: 'string' },
      outfile: { type: 'string', short: 'o' },
      strict: { type: 'boolean' },
      'dry-run': { type: 'boolean' },
      'package-manager': { type: 'string' },
      json: { type: 'boolean' },
      help: { type: 'boolean', short: 'h' },
      version: { type: 'boolean', short: 'v' },
    },
  });
  if (values.version) {
    const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
    return console.log(pkg.version);
  }
  if (values.help || process.argv.length === 2) return console.log(help);

  const [command, input] = positionals;
  const options = () =>
    loadOptions({
      configFile: values.config,
      ...(values.registry === undefined ? {} : { registry: readRegistry(values.registry) }),
    });
  if (command === 'add') {
    if (input !== undefined || values.strict || values.outfile !== undefined) {
      throw new Error('add does not accept an entry, --strict or --outfile');
    }
    const { addReplacements } = await import('./add.js');
    const report = await addReplacements(
      options(),
      values['dry-run'] ?? false,
      values['package-manager'],
    );
    if (values.json) console.log(JSON.stringify(report));
    else {
      const names = report.dryRun ? report.packages : report.added;
      if (names.length) {
        const label = report.dryRun ? 'Would add' : 'Added';
        console.log(`${label} with ${report.packageManager}: ${names.join(', ')}`);
      } else if (!report.errors.length) console.log('No replacement dependencies to add.');
      if (report.skipped.length) console.log('Skipped: ' + report.skipped.join(', '));
      for (const error of report.errors) console.error(error);
    }
    if (report.errors.length) process.exitCode = 1;
    return;
  }
  if (command !== 'check' && command !== 'build') throw new Error('Expected check, build or add');
  if (values['dry-run'] || values['package-manager'] !== undefined) {
    throw new Error('--dry-run and --package-manager are only valid for add');
  }
  if (positionals.length > 2) throw new Error('Expected only one entry file');
  const checking = command === 'check';
  const outfile = values.outfile;
  if (checking && outfile !== undefined) throw new Error('--outfile is only valid for build');
  if (!checking && (!input || !outfile)) throw new Error('build requires an entry and --outfile');
  const entry = input || defaultEntry();
  const config = options();
  const target = config.nodeCompat === undefined ? workerTarget(process.cwd()) : undefined;
  const mode = values.strict ? 'strict' : (config.mode ?? 'safe');
  const findings: Finding[] = [];
  let parents: Parents = new Map();
  let warnings: string[] = [];
  let errors: string[] = [];
  async function bundle(diagnostics?: Plugin, report = findings) {
    const { default: phinbel } = await import('./bundlers/esbuild.js');
    return build({
      entryPoints: [resolve(entry)],
      ...(checking || diagnostics ? { write: false, outdir: '.phinbel-check' } : { outfile }),
      format: 'esm',
      platform: 'browser',
      // Workers import .wasm files as precompiled WebAssembly.Module values.
      // Keep the import and emit a content-addressed sibling asset, including
      // for dynamic imports. check and diagnostic builds use write: false.
      loader: { '.wasm': 'copy' },
      target: 'es2022',
      conditions: ['workerd', 'worker', 'module'],
      bundle: true,
      metafile: true,
      logLevel: 'silent',
      plugins: [
        ...(diagnostics ? [diagnostics] : []),
        phinbel({
          ...config,
          configFile: false,
          // An in-memory check or diagnostic retry can walk past rejected
          // entries without ever writing an unsupported bundle.
          mode: (checking || diagnostics) && mode === 'strict' ? 'safe' : mode,
          onFinding: (finding) => report.push(finding),
        }),
        workerURLs(entry, {
          ...config,
          nodeCompat: config.nodeCompat ?? target?.nodeCompat,
          mode,
          onFinding: (finding) => report.push(finding),
        }),
        workerBuiltins(config.nodeCompat ?? target?.nodeCompat, config.nodeCompat ?? target?.fs),
      ],
    });
  }
  try {
    const result = await bundle();
    parents = bundleParents(result.metafile, entry);
    warnings = format(result.warnings, 'warning');
  } catch (error) {
    const rejected =
      !checking && mode === 'strict' && findings.some((f) => f.action === 'unsupported');
    if (rejected || findings.some((f) => f.importer !== resolve(entry))) {
      const graph: Graph = new Map();
      const retry: Finding[] = [];
      const result = await bundle(recordImports(graph), retry).catch(() => undefined);
      parents = result
        ? bundleParents(result.metafile, entry)
        : shortestPaths(graph.get('')?.[0] ?? resolve(entry), graph);
      // Strict resolution can stop at the first unsupported ancestor.
      // Keep its original errors and report any additional reachable files.
      if (rejected) {
        const reported = new Set(findings.map((f) => JSON.stringify(f)));
        for (const finding of retry) {
          if (!reported.has(JSON.stringify(finding))) findings.push(finding);
        }
      }
    }
    if (error instanceof Error && 'errors' in error && Array.isArray(error.errors)) {
      errors = error.errors.length ? format(error.errors, 'error') : [message(error)];
      if ('warnings' in error && Array.isArray(error.warnings))
        warnings = format(error.warnings, 'warning');
    } else {
      errors = [message(error)];
    }
  }

  const rows = findings
    .map(traces(parents))
    .sort((a, b) => a.importer.localeCompare(b.importer) || a.source.localeCompare(b.source));
  if (mode === 'strict' && rows.some((row) => row.action === 'unsupported') && !errors.length) {
    errors.push('Unsupported dependency detected in strict mode');
  }
  if (values.json) {
    console.log(
      JSON.stringify({ command, mode, entry, outfile, findings: rows, warnings, errors }),
    );
  } else {
    for (const row of rows) {
      const label =
        (checking || mode === 'audit') && row.action === 'replace' ? 'would replace' : row.action;
      const target = row.replacement ? ' → ' + row.replacement : '';
      console.log(
        `[${label}] ${row.source}@${row.version}${target}\n  ${row.trail.join(' → ')}\n  ${row.reason}`,
      );
    }
    for (const text of [...warnings, ...errors]) console.error(text);
    const count = rows.length === 1 ? '1 finding' : `${rows.length} findings`;
    if (!errors.length)
      console.log(`${checking ? 'Checked ' + entry : 'Built ' + outfile} (${count})`);
  }
  if (errors.length) process.exitCode = 1;
}

main().catch((error) => {
  const text = message(error);
  if (process.argv.includes('--json')) console.log(JSON.stringify({ errors: [text] }));
  else console.error(`phinbel: ${text}\nRun phinbel --help for usage.`);
  process.exitCode = 2;
});
