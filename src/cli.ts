#!/usr/bin/env node
import { existsSync, readFileSync } from 'node:fs';
import { isBuiltin } from 'node:module';
import { relative, resolve } from 'node:path';
import { parseArgs } from 'node:util';

import { build, formatMessagesSync, type Message, type Metafile, type Plugin } from 'esbuild';

import { loadOptions } from './config.js';
import type { Finding } from './core.js';

const help = `Phinbel for Cloudflare Workers

  phinbel check [entry] [--strict] [--no-node-compat] [--json] [--config file]
  phinbel build <entry> --outfile <file> [--strict] [--no-node-compat] [--json] [--config file]
  phinbel add [--dry-run] [--package-manager name] [--json] [--config file]

check   Trace reachable imports with esbuild without executing or writing the app.
        Defaults to src/index or index (.ts, .js, .mts, .mjs, .tsx, .jsx, .cts, .cjs).
build   Bundle a Worker as an ES module with compatible replacements.
add     Save packages needed by configured replacements in dependencies.

  -o, --outfile <file>   Output file for build
  -c, --config <file>    Config file (defaults to phinbel.config.ts or phinbel.json)
      --strict           Fail on known unsupported dependencies
      --no-node-compat   Target a Worker without nodejs_compat (check and build)
      --dry-run          Preview add without running the package manager
      --package-manager  Override detection for add (pnpm, npm, yarn or bun)
                         Defaults to pnpm if no manager is detected.
      --json             Emit a JSON report
  -h, --help             Print this help
  -v, --version          Print the installed version

check and build assume nodejs_compat by default. They do not read deployment flags.
For CI on a Worker without nodejs_compat, use both flags together.
  phinbel check src/worker.ts --strict --no-node-compat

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

const nodeCompatAdvice =
  'Use browser shims or enable nodejs_compat and set nodeCompat to true (omit --no-node-compat).';

// An external require() in an ES module becomes a dynamic require shim that
// cannot run on Workers. Bridge static CommonJS calls with a real ESM import.
const workerBuiltins = (nodeCompat = true): Plugin => ({
  name: 'phinbel-worker-builtins',
  setup(ctx) {
    const probe = Symbol('phinbel-browser-resolution');
    const unavailable = (id: string) =>
      `${id} is unavailable with nodeCompat: false. ${nodeCompatAdvice}`;
    ctx.onResolve({ filter: /^[a-z_]/ }, async ({ path, pluginData, ...context }) => {
      if (pluginData === probe) return;
      let id = path;
      if (!/^(node|cloudflare|workerd):/.test(path)) {
        if (!isBuiltin(path)) return;
        // Let esbuild retain installed shims and browser-field mappings,
        // including modules disabled with false. Only fall back on a miss.
        const browser = await ctx.resolve(path, { ...context, pluginData: probe });
        if (!browser.errors.length) return;
        id = 'node:' + path;
      }
      if (!nodeCompat && id.startsWith('node:')) {
        // Preserve optional dependencies: throw only if a guarded call runs.
        if (context.kind === 'require-call' || context.kind === 'dynamic-import')
          return { path: id, namespace: 'phinbel-unavailable' };
        return { errors: [{ text: unavailable(id), detail: id }] };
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

// A rejected build has no metafile. On the diagnostic retry, remember the
// first incoming edge before esbuild loads each file, even if loading fails.
function recordParents(parents: Parents): Plugin {
  return {
    name: 'phinbel-diagnostic-trails',
    setup(ctx) {
      const probe = Symbol('phinbel-trace');
      ctx.onResolve({ filter: /.*/ }, async ({ path, pluginData, ...context }) => {
        // Skip nested resolver probes from this plugin, Phinbel and workerBuiltins.
        if (pluginData !== undefined) return;
        const result = await ctx.resolve(path, { ...context, pluginData: probe });
        if (result.namespace === 'file' && !result.external && !parents.has(result.path)) {
          parents.set(result.path, context.importer || undefined);
        }
        return result;
      });
    },
  };
}

// Traverse the actual bundle graph once. A single shortest path per input
// avoids exponential output for shared dependencies and handles cycles.
function bundleParents(meta: Metafile, entry: string): Parents {
  const entryPoint = Object.values(meta.outputs).find((output) => output.entryPoint)?.entryPoint;
  const root = resolve(entryPoint ?? entry);
  const parents = new Map<string, string | undefined>([[root, undefined]]);
  const inputs = new Map(Object.entries(meta.inputs).map(([path, info]) => [resolve(path), info]));
  for (const path of parents.keys()) {
    for (const edge of inputs.get(path)?.imports ?? []) {
      if (edge.external) continue;
      const child = resolve(edge.path);
      if (!parents.has(child)) parents.set(child, path);
    }
  }
  return parents;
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

function format(messages: Message[], kind: 'error' | 'warning') {
  return formatMessagesSync(messages, { kind, color: false }).map((text) => text.trim());
}

function formatErrors(messages: Message[], json = false) {
  if (json) return format(messages, 'error');
  const unavailable = new Set<string>();
  const other = messages.filter((m) => {
    if (m.pluginName !== 'phinbel-worker-builtins' || typeof m.detail !== 'string') return true;
    unavailable.add(m.detail);
    return false;
  });
  if (messages.length - other.length < 2) return format(messages, 'error');
  return [
    `Unavailable with nodeCompat: false — ${[...unavailable].sort().join(', ')}. ${nodeCompatAdvice} Run with --json for locations.`,
    ...format(other, 'error'),
  ];
}

function printFindings(rows: (Finding & { trail: string[] })[], preview: boolean) {
  const groups = new Map<string, { row: (typeof rows)[number]; packages: Map<string, number> }>();
  for (const row of rows) {
    const key = JSON.stringify([row.action, row.reason, row.replacement, row.requiresNodeCompat]);
    const group = groups.get(key) ?? { row, packages: new Map<string, number>() };
    const name = row.source + '@' + row.version;
    group.packages.set(name, (group.packages.get(name) ?? 0) + 1);
    if (row.trail.length < group.row.trail.length) group.row = row;
    groups.set(key, group);
  }
  for (const { row, packages } of groups.values()) {
    const label = preview && row.action === 'replace' ? 'would replace' : row.action;
    const names = [...packages].map(([name, count]) =>
      count === 1 ? name : name + ' (' + count + ' findings)',
    );
    const target = row.replacement ? ' → ' + row.replacement : '';
    const requirement = row.requiresNodeCompat ? ' Requires nodejs_compat on the Worker.' : '';
    console.log(`[${label}] ${names.join(', ')}${target}\n  ${row.reason}${requirement}`);
    console.log('  ' + row.trail.join(' → '));
  }
  if (groups.size < rows.length) console.log('Use --json for all import paths.');
}

async function main() {
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: {
      config: { type: 'string', short: 'c' },
      outfile: { type: 'string', short: 'o' },
      strict: { type: 'boolean' },
      'no-node-compat': { type: 'boolean' },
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
  if (command === 'add') {
    if (values['no-node-compat'])
      throw new Error('--no-node-compat is only valid for check and build');
    if (input !== undefined || values.strict || values.outfile !== undefined) {
      throw new Error('add does not accept an entry, --strict or --outfile');
    }
    const { addReplacements } = await import('./add.js');
    const report = await addReplacements(
      loadOptions({ configFile: values.config }),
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
  const config = loadOptions({ configFile: values.config });
  if (values['no-node-compat']) config.nodeCompat = false;
  const mode = values.strict ? 'strict' : (config.mode ?? 'safe');
  const findings: Finding[] = [];
  let parents: Parents = new Map();
  let warnings: string[] = [];
  let errors: string[] = [];
  async function bundle(diagnostics?: Plugin) {
    const { default: phinbel } = await import('./bundlers/esbuild.js');
    return build({
      entryPoints: [resolve(entry)],
      ...(checking || diagnostics ? { write: false, outdir: '.phinbel-check' } : { outfile }),
      format: 'esm',
      platform: 'browser',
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
          // Trace the same graph as build but defer strict failures until we
          // have all findings and their importer paths.
          mode: checking && mode === 'strict' ? 'safe' : mode,
          onFinding: (finding) => {
            if (!diagnostics) findings.push(finding);
          },
        }),
        workerBuiltins(config.nodeCompat),
      ],
    });
  }
  try {
    const result = await bundle();
    parents = bundleParents(result.metafile, entry);
    warnings = format(result.warnings, 'warning');
  } catch (error) {
    if (findings.some((finding) => finding.importer !== resolve(entry))) {
      // Reproduce the graph in memory, retaining only the original diagnostics.
      await bundle(recordParents(parents)).catch(() => {});
    }
    if (error instanceof Error && 'errors' in error && Array.isArray(error.errors)) {
      errors = error.errors.length ? formatErrors(error.errors, values.json) : [message(error)];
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
    printFindings(rows, checking || mode === 'audit');
    if (rows.some((row) => row.requiresNodeCompat)) {
      console.log(
        'Phinbel assumes nodejs_compat. For a Worker without it, run with --strict --no-node-compat.',
      );
    }
    if (!errors.length && rows.some((row) => row.action === 'unsupported')) {
      console.log('Use --strict to fail on unsupported dependencies.');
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
