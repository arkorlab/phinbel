import fs, { readFileSync, realpathSync, statSync } from 'node:fs';
import { createRequire, findPackageJSON, isBuiltin } from 'node:module';
import { basename, dirname, isAbsolute, join, relative, resolve as absolute, sep } from 'node:path';

import type enhancedResolve from 'enhanced-resolve';

import { commonJSNames } from './commonjs.js';
import { requestNames } from './filters.js';
import { warnFinding } from './findings.js';
import { getRegistry, getSourceRules, type CompatibilityRegistry } from './registry.js';
import { awsCjsOnly, crcStream, runtimeSources, xzImportOnly, xzMissing } from './rules.js';
import { nativeBinding } from './runtime-bindings.js';
import { isLegacyXZWrapper, rewriteSource, sourceFilter } from './source-rules.js';
import { provides as workerProvides, type WorkerTarget } from './wrangler.js';

export { sourceRules } from './rules.js';
export { rules, unsupported } from './registry.js';

export interface Options {
  mode?: 'safe' | 'strict' | 'audit';
  /** Replace all built-in compatibility checks, or disable them with false. */
  registry?: CompatibilityRegistry | false;
  /** Resolve explicit replacement modules from here. Defaults to the working directory. */
  root?: string;
  /** Exact import specifiers that must remain untouched. */
  exclude?: string[];
  /** Map an exact package import to an installed package or a project file. */
  overrides?: Record<string, string>;
  /** Whether the target supplies Node.js compatibility, including global Buffer. */
  nodeCompat?: boolean;
  /** Limit the Vite plugin to these server environments. */
  environments?: string[];
  onFinding?: (finding: Finding) => void;
}

export interface Finding {
  source: string;
  importer: string;
  /** Absent for built-ins or when only the replacement resolves for this target. */
  resolved?: string;
  /** Exact package version, 'unknown', or 'builtin' for runtime modules. */
  version: string;
  action: 'replace' | 'unsupported' | 'skip';
  reason: string;
  replacement?: string;
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function text(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0 && !value.includes('\0');
}

const keys = new Set([
  'mode',
  'registry',
  'root',
  'exclude',
  'overrides',
  'nodeCompat',
  'environments',
  'onFinding',
]);

function validateAndGetRegistry(value: unknown) {
  if (!record(value)) throw new TypeError('Phinbel options must be an object');
  for (const key of Object.keys(value)) {
    if (!keys.has(key)) throw new TypeError('Unknown Phinbel option: ' + key);
  }
  const { mode, root, exclude, overrides, nodeCompat, environments, onFinding } = value;
  if (mode !== undefined && mode !== 'safe' && mode !== 'audit' && mode !== 'strict')
    throw new TypeError('mode must be safe, strict or audit');
  if (root !== undefined && !text(root)) throw new TypeError('root must be a path');
  if (nodeCompat !== undefined && typeof nodeCompat !== 'boolean')
    throw new TypeError('nodeCompat must be a boolean');
  if (onFinding !== undefined && typeof onFinding !== 'function')
    throw new TypeError('onFinding must be a function');
  for (const [key, list] of Object.entries({ exclude, environments })) {
    if (list !== undefined && (!Array.isArray(list) || !list.every(text)))
      throw new TypeError(key + ' must be a string array');
  }
  if (overrides !== undefined) {
    if (!record(overrides)) throw new TypeError('overrides must be a package mapping');
    for (const [key, target] of Object.entries(overrides)) {
      if (
        !/^(?:@[\w.-]+\/)?[\w-][\w.-]*(?:\/[\w.-]+)*$/u.test(key) ||
        isBuiltin(key) ||
        runtimeSources.has(key) ||
        !text(target) ||
        isBuiltin(target) ||
        runtimeSources.has(target) ||
        target === key
      )
        throw new TypeError('Invalid overrides entry for ' + key);
    }
  }
  return getRegistry(value.registry as Options['registry']);
}

export function validateOptions(value: unknown): asserts value is Options {
  validateAndGetRegistry(value);
}

// Hosts may pass a virtual ID or append a query. A literal # or ? can also
// belong to the actual file name, so verify ambiguous paths on disk.
function fileId(file: string) {
  if (!isAbsolute(file) || file.includes('\0')) return false;
  return !/[?#]/.test(file) || statSync(file, { throwIfNoEntry: false })?.isFile();
}

function installedName(dir: string) {
  const parent = dirname(dir);
  if (basename(parent) === 'node_modules') return basename(dir);
  if (basename(parent).startsWith('@') && basename(dirname(parent)) === 'node_modules') {
    return basename(parent) + '/' + basename(dir);
  }
}

function packageAt(file: string, dependencies?: enhancedResolve.ResolveContext) {
  let dir = dirname(file);
  while (basename(dir) !== 'node_modules' && dirname(dir) !== dir) {
    let pkg: unknown;
    const manifest = join(dir, 'package.json');
    try {
      pkg = JSON.parse(readFileSync(manifest, 'utf8'));
      dependencies?.fileDependencies?.add(manifest);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      dependencies?.missingDependencies?.add(manifest);
    }
    const name = record(pkg) && text(pkg.name) ? pkg.name : undefined;
    // npm aliases and nameless packages still have an import specifier.
    // Keep it separate from the verified name used by automatic rules.
    const source = installedName(dir) ?? name;
    if (source) {
      const version = record(pkg) && text(pkg.version) ? pkg.version : 'unknown';
      return { dir, name, source, version };
    }
    dir = dirname(dir);
  }
}

// Explicit replacements live in the application, even when the import came
// from a nested dependency. Prefer Worker and browser exports over Node's.
type ImportKind = 'import' | 'require';
type EntryKind = ImportKind | (() => ImportKind);
type ResolveContext = enhancedResolve.ResolveContext & {
  /** Hosts without Node's 'module.exports' interop can supply a local CommonJS proxy. */
  requireModuleExports?: (file: string) => string;
  /** A host that cannot discover CommonJS names across chunks can re-export them. */
  importCommonJS?: (file: string, names: string[]) => string;
};
interface EntryContext {
  dependencies?: enhancedResolve.ResolveContext;
  cacheComponents?: boolean;
  resolveExtensions?: string[];
  skip?: () => boolean;
  resolveRoot?: (dir: string, name: string) => Promise<string | false>;
}

const extensions = ['.js', '.mjs', '.cjs', '.ts', '.mts', '.cts', '.jsx', '.tsx', '.json'];

const require = createRequire(import.meta.url);

function fileResolver(options: enhancedResolve.ResolveOptionsOptionalFS) {
  // Most builds use only the host resolver. Load the synchronous resolver
  // on the first override or Turbopack entry probe.
  const { ResolverFactory } = require('enhanced-resolve') as typeof enhancedResolve;
  const resolver = ResolverFactory.createResolver({
    ...options,
    // The default filesystem caches package.json for four seconds, which
    // can outlive a complete watch rebuild.
    fileSystem: fs,
    useSyncFileSystemCalls: true,
  });
  return (root: string, source: string, dependencies?: enhancedResolve.ResolveContext) => {
    const id = resolver.resolveSync({}, root, source, dependencies);
    if (!id) return false;
    // resolveSync serializes a webpack request. Decode literal hashes before
    // comparing entries or reporting paths, keeping resource suffixes distinct.
    const { request, query, fragment } = resolver.parse(id);
    return query || fragment ? false : request;
  };
}

function workerResolver(kind: ImportKind) {
  return fileResolver({
    conditionNames: ['workerd', 'worker', 'browser', 'module', kind, 'production'],
    // Package fields predate conditional exports. A require() caller can
    // expect module.exports itself (e.g. a function), not an ESM namespace.
    mainFields: kind === 'require' ? ['browser', 'main', 'module'] : ['browser', 'module', 'main'],
    // Object-form browser fields redirect individual files, including main.
    aliasFields: ['browser'],
    extensions,
  });
}
const worker: Partial<Record<ImportKind, ReturnType<typeof workerResolver>>> = {};

export function resolveWorker(
  root: string,
  target: string,
  kind?: ImportKind,
  dependencies?: enhancedResolve.ResolveContext,
) {
  const resolve = (kind: ImportKind) =>
    (worker[kind] ??= workerResolver(kind))(root, target, dependencies);
  if (kind) return resolve(kind);
  // Some hosts expose only the file, without the dependency category.
  try {
    return resolve('import');
  } catch (error) {
    try {
      return resolve('require');
    } catch {
      throw error;
    }
  }
}

// An extensionless server entry can have JS and TS siblings. Every probe
// for the original file must follow Turbopack's order. Node's require.resolve
// and the Worker resolver can otherwise mistake a direct subpath for the root.
const nextExtensions = ['.tsx', '.ts', '.jsx', '.js', '.mjs', '.node', '.json'];

function serverResolvers(extensions: string[]) {
  function probe(kind: ImportKind, ...conditions: string[]) {
    const edge = conditions.includes('edge-light');
    return fileResolver({
      // "module" is both an active export condition and a legacy entry
      // field in Turbopack. Edge also enables browser mappings.
      conditionNames: [...conditions, kind, 'module', 'production'],
      mainFields: edge ? ['browser', 'module', 'main'] : ['module', 'main'],
      aliasFields: edge ? ['browser'] : [],
      extensions,
    });
  }

  const kinds = ['import', 'require'] as const;
  const ordinary = kinds.flatMap((kind) => [
    probe(kind, 'node'),
    probe(kind, 'react-server', 'node'),
    probe(kind, 'edge-light', 'browser'),
    probe(kind, 'react-server', 'edge-light', 'browser'),
  ]);
  // Cache Components adds next-js on eligible Node routes only.
  const cached = [
    ...ordinary,
    ...kinds.flatMap((kind) => [
      probe(kind, 'next-js', 'node'),
      probe(kind, 'next-js', 'react-server', 'node'),
    ]),
  ];
  return { ordinary, cached };
}

// Loader options are deserialized for each file. Reuse the last configuration
// without retaining a resolver set for every application in a long-lived process.
let lastServer: { key: string; resolvers: ReturnType<typeof serverResolvers> } | undefined;
function serverEntries(extensions = nextExtensions) {
  const key = JSON.stringify(extensions);
  if (lastServer?.key !== key) lastServer = { key, resolvers: serverResolvers(extensions) };
  return lastServer.resolvers;
}

function lookup(source: string, importer: string) {
  try {
    return createRequire(importer).resolve(source);
  } catch (error) {
    // Nano ID 3.1.14 mixes export conditions and subpaths. The recovery
    // below checks the exact package metadata before accepting its JS.
    if (
      source === 'nanoid' &&
      (error as NodeJS.ErrnoException).code === 'ERR_INVALID_PACKAGE_CONFIG'
    )
      return;
    if (
      ['MODULE_NOT_FOUND', 'ERR_PACKAGE_PATH_NOT_EXPORTED'].includes(
        (error as NodeJS.ErrnoException).code ?? '',
      )
    )
      return;
    throw error;
  }
}

// Some bundlers fall through a missing main file to a hoisted copy of XZ.
// Recover the nearer version only when the selected file is a normal root
// farther along this importer's search path. Aliases to other files win.
function hoistedXZ(importer: string, nearest: string, selected: string) {
  const dir = dirname(dirname(selected));
  if (
    installedName(dir) !== 'node-liblzma' ||
    !['lib/lzma.js', 'lib/lzma.browser.js', 'lib/XzStream.js'].some(
      (entry) => join(dir, entry) === selected,
    )
  )
    return false;
  const paths = createRequire(importer).resolve.paths('node-liblzma') ?? [];
  const index = paths.indexOf(dirname(nearest));
  if (index < 0) return false;
  return paths.slice(index + 1).some((path) => {
    const copy = join(path, 'node-liblzma');
    return (
      copy === dir ||
      (statSync(copy, { throwIfNoEntry: false })?.isDirectory() && realpathSync(copy) === dir)
    );
  });
}

// A few published roots fail *before* the resolver sees a file. Only
// recover the exact known metadata defects, from the importer's own copy.
// Never fall back through an arbitrary exports map or to a parent version.
function publishedEntry(
  source: string,
  importer: string,
  kind: ImportKind | undefined,
  dependencies?: enhancedResolve.ResolveContext,
  selectedFile?: string,
) {
  if (
    source !== 'crypto-random-string' &&
    source !== 'bigint-buffer' &&
    source !== 'nanoid' &&
    source !== '@mongodb-js/zstd' &&
    source !== '@aws-sdk/util-utf8-node' &&
    source !== '@aws-sdk/util-base64-node' &&
    source !== '@aws-sdk/util-buffer-from' &&
    source !== 'node-liblzma'
  )
    return;
  if (!fileId(importer)) return;
  const manifest = findPackageJSON(source, importer);
  if (!manifest || !statSync(manifest, { throwIfNoEntry: false })?.isFile()) return;
  dependencies?.fileDependencies?.add(manifest);
  const pkg: unknown = JSON.parse(readFileSync(manifest, 'utf8'));
  if (!record(pkg) || pkg.name !== source || !text(pkg.version)) return;
  const dir = dirname(manifest);
  const main = source === 'crypto-random-string' ? './browser.js' : pkg.main;
  if (!text(main)) return;
  let selected = main;
  function missing(path: string) {
    const file = join(dir, path);
    if (statSync(file, { throwIfNoEntry: false })) return false;
    dependencies?.missingDependencies?.add(file);
    return true;
  }
  if (source === 'crypto-random-string') {
    // 5.0.0 has neither a default nor a workerd export. Use its own
    // browser entry only if the host couldn't select an implementation.
    const map = pkg.exports;
    if (
      pkg.version !== '5.0.0' ||
      pkg.type !== 'module' ||
      pkg.main !== undefined ||
      !record(map) ||
      map.node !== './index.js' ||
      map.browser !== main ||
      map.types !== './index.d.ts' ||
      Object.keys(map).length !== 3
    )
      return;
  } else if (source === 'node-liblzma') {
    const version = pkg.version;
    const legacy = xzMissing.find(
      (row) => row.versions.includes(version) && main === './' + row.entries[0],
    );
    if (
      legacy &&
      pkg.type === undefined &&
      pkg.exports === undefined &&
      pkg.module === undefined &&
      pkg.browser === undefined &&
      installedName(dir) === source &&
      missing(main) &&
      // Turbopack's importer loader can run before normal directory resolution.
      ['index.js', 'index.json', 'index.node'].every(missing) &&
      (!selectedFile || hoistedXZ(importer, dir, selectedFile))
    ) {
      return { version, missing: main, replacement: legacy.missingReplacement };
    }
    if (selectedFile) return;
    const root = record(pkg.exports) && pkg.exports['.'];
    if (
      kind !== 'require' ||
      !xzImportOnly.includes(pkg.version) ||
      pkg.type !== 'module' ||
      main !== './lib/lzma.js' ||
      !record(root) ||
      root.import !== main ||
      Object.keys(root).some((key) => key !== 'import' && key !== 'types')
    )
      return;
  } else if (source === 'nanoid') {
    const map = pkg.exports;
    const root = record(map) && map['.'];
    if (
      pkg.version !== '3.1.14' ||
      pkg.type !== 'module' ||
      main !== 'index.cjs' ||
      pkg.module !== 'index.js' ||
      !record(pkg.browser) ||
      pkg.browser['./index.js'] !== './index.browser.js' ||
      !record(map) ||
      map['index.d.ts'] !== 'index.d.ts' ||
      Object.keys(map).some((key) => !key.startsWith('.') && key !== 'index.d.ts') ||
      !record(root) ||
      root.browser !== './index.browser.js' ||
      root.require !== './index.cjs' ||
      root.import !== './index.js' ||
      root.types !== 'index.d.ts' ||
      Object.keys(root).length !== 4
    )
      return;
    selected = root.browser;
  } else if (pkg.exports !== undefined) return;
  else if (source === '@mongodb-js/zstd') {
    // This prerelease put the same loader as 2.0.0 under lib/ but kept
    // the 1.x main field. Never supersede a repaired package.
    if (
      pkg.version !== '2.0.0-alpha.0' ||
      main !== 'index.js' ||
      pkg.module !== undefined ||
      pkg.browser !== undefined ||
      !missing(main)
    )
      return;
    selected = 'lib/index.js';
  } else if (source === 'bigint-buffer') {
    // The browser map omits "./" on both sides.
    if (!['0.1.0', '0.1.1', '0.1.2', '0.1.3'].includes(pkg.version)) return;
    const base = pkg.version === '0.1.0' || pkg.version === '0.1.1' ? 'build/src/' : 'dist/';
    if (
      main !== base + 'node.js' ||
      !record(pkg.browser) ||
      pkg.browser[main] !== base + 'browser.js'
    )
      return;
    if (pkg.version === '0.1.1') {
      // Neither advertised variant was shipped. Only the shared build exists.
      if (pkg.module !== undefined || !missing(main) || !missing(base + 'browser.js')) return;
      selected = base + 'index.js';
    }
  } else {
    // The SDK gamma releases advertise a module file they did not ship.
    if (
      !awsCjsOnly.includes(pkg.version) ||
      main !== './dist/cjs/index.js' ||
      pkg.module !== './dist/es/index.js'
    )
      return;
    if (!missing(pkg.module)) return;
  }
  const file = join(dir, selected);
  if (!statSync(file, { throwIfNoEntry: false })?.isFile()) {
    dependencies?.missingDependencies?.add(file);
    return;
  }
  dependencies?.fileDependencies?.add(file);
  const entry = realpathSync(file);
  const packageDir = realpathSync(dir);
  if (entry !== join(packageDir, selected)) return;
  const installed = packageAt(entry, dependencies);
  if (
    installed?.source !== source ||
    installed.name !== source ||
    installed.version !== pkg.version ||
    installed.dir !== packageDir
  )
    return;
  return { entry, pkg: installed };
}

// A build host may know which capabilities are actually available. Keep
// this separate from the user's explicit choice and from registry data.
interface RuntimeContext {
  target?: WorkerTarget;
  /** Some output formats cannot bind imports from a native adapter. */
  allowNative?: boolean;
  unverified?: (source: string, requirement: string) => void;
}

export function createResolver(options: Options = {}, runtime: RuntimeContext = {}) {
  const registry = validateAndGetRegistry(options);
  const buffer = options.nodeCompat ?? runtime.target?.globalBuffer;
  const modules = options.nodeCompat ?? runtime.target?.nodeCompat;
  const { rules, unsupported: reasons } = registry;
  const sourceRules = getSourceRules(registry);
  const unsupported = new Map(Object.entries(reasons));
  const guarded = new Map<string, string>();
  for (const rule of [...rules, ...sourceRules]) {
    if (rule.unverifiedReason) guarded.set(rule.name, rule.unverifiedReason);
  }
  const root = absolute(options.root ?? process.cwd());
  const overrides = new Map(Object.entries(options.overrides ?? {}));
  const builtins = new Map(
    [...runtimeSources].filter(([, rule]) => registry.builtins?.includes(rule.name)),
  );
  const names = requestNames(options, registry, sourceRules);
  const has = (source: string) => names.has(source);

  // Worker fstat reports the same inode for every file. Track descriptors
  // at open time only if this importer actually consumes the known add-on.
  function usesFlock(importer: string, dependencies?: enhancedResolve.ResolveContext) {
    if (!has('fs-ext') || overrides.has('fs-ext') || !fileId(importer)) return false;
    try {
      const contents = readFileSync(importer, 'utf8');
      if (!contents.includes('fs-ext')) return false;
      const collect = createRequire(import.meta.url)(
        './static-imports.cjs',
      ) as typeof import('./static-imports.cjs');
      if (!collect(importer, contents, (id) => id === 'fs-ext').length) return false;
      const entry = lookup('fs-ext', importer);
      if (!entry) return false;
      const addOn = packageAt(entry, dependencies);
      if (!addOn || addOn.name !== 'fs-ext' || addOn.source !== 'fs-ext') return false;
      return sourceRules.some(
        (r) =>
          r.name === addOn.name &&
          r.versions.includes(addOn.version) &&
          r.entries.includes(relative(addOn.dir, entry).split(sep).join('/')),
      );
    } catch {
      return false;
    }
  }

  function notify(finding: Finding) {
    const { action, source, version, importer, reason } = finding;
    options.onFinding?.(finding);
    if (action === 'unsupported' && options.mode === 'strict') {
      throw new Error('[phinbel] ' + source + '@' + version + ' from ' + importer + ': ' + reason);
    }
    if (!options.onFinding && (action === 'unsupported' || options.mode === 'audit')) {
      warnFinding(finding);
    }
    return options.mode !== 'audit';
  }

  // Transform only files already loaded by the host. The entry, package
  // scope, relative imports and resolution of external modules stay intact.
  function transform(file: string, code: string, dependencies?: enhancedResolve.ResolveContext) {
    if (!sourceFilter.test(file) || !fileId(file)) return;
    let pkg = packageAt(file, dependencies);
    // Some releases repeat their complete package.json under dist/. Use the
    // installation-relative path only if both manifests verify the same
    // identity. Do not cross a package boundary, alias or version change.
    if (
      pkg &&
      basename(pkg.dir) === 'dist' &&
      pkg.name &&
      installedName(dirname(pkg.dir)) === pkg.name
    ) {
      const root = packageAt(pkg.dir, dependencies);
      if (!root || root.name !== pkg.name || root.version !== pkg.version) return;
      pkg = root;
    }
    if (!pkg || pkg.name !== pkg.source || !has(pkg.source) || overrides.has(pkg.source)) return;
    const { source, version } = pkg;
    const entry = relative(pkg.dir, file).split(sep).join('/');
    const rule = sourceRules.find(
      (r) => r.name === source && r.versions.includes(version) && r.entries.includes(entry),
    );
    if (!rule) return;
    const context = { source, version, importer: file, resolved: file };
    // An application may have supplied its own JS in place of the missing
    // wrapper. Impose the Node requirements only on a recognized addon load.
    if (rule.missingReplacement && !isLegacyXZWrapper(code)) return;
    if (rule.needsNode && buffer === undefined)
      runtime.unverified?.(source, 'Node.js built-ins and global Buffer');
    if (rule.needsNode && buffer === false) {
      notify({
        ...context,
        action: 'unsupported',
        reason:
          source === 'node-liblzma'
            ? 'The Node entry needs streams and Buffer. Enable nodejs_compat or use the browser entry.'
            : source === 'ssh2' || source.startsWith('ssh2-')
              ? 'SSH needs Node.js networking, streams and crypto. Enable nodejs_compat.'
              : source + ' requires Node.js built-ins. Enable nodejs_compat.',
      });
      return;
    }
    const result = rewriteSource(source, version, entry, file, code, (file) =>
      dependencies?.fileDependencies?.add(file),
    );
    if (result === code) return;
    if (notify({ ...context, action: 'replace', reason: rule.reason })) return result;
  }

  function decide(
    source: string,
    importer: string,
    resolved: string | undefined,
    pkg: ReturnType<typeof packageAt>,
    kind?: EntryKind,
    dependencies?: ResolveContext,
    hasStream = modules,
  ) {
    const version = pkg?.version ?? 'unknown';
    function report(action: Finding['action'], reason: string, replacement?: string) {
      const finding = { source, importer, resolved, version, action, reason, replacement };
      return notify(finding) ? replacement : undefined;
    }

    const override = overrides.get(source);
    if (override) {
      // A loader may need to parse the source to determine its module kind.
      // Only request that analysis when selecting a replacement export.
      const target = resolveWorker(
        root,
        override,
        typeof kind === 'function' ? kind() : kind,
        dependencies,
      );
      if (!target || !isAbsolute(target) || target === resolved) {
        throw new Error(
          '[phinbel] Cannot replace ' + source + ' with ' + override + ' from ' + root,
        );
      }
      return report('replace', 'Explicit project override', target);
    }
    // A user alias or an upstream plugin may already have changed the package.
    if (!resolved || !pkg || source !== pkg.name) return;
    const reason = unsupported.get(source);
    if (reason) return report('unsupported', reason);
    const entry = relative(pkg.dir, resolved).split(sep).join('/');
    function importCommonJS(file: string) {
      if (kind !== 'import' || !dependencies?.importCommonJS || options.mode === 'audit') return;
      const names = commonJSNames(source, version, entry);
      if (!names) return;
      // A user-provided replacement for an absent wrapper has its own API.
      // Only re-export the named API of a recognized CoffeeScript build.
      if (edit?.missingReplacement && !isLegacyXZWrapper(readFileSync(file, 'utf8'))) return;
      return dependencies.importCommonJS(file, names);
    }
    const candidates = rules.filter((rule) => rule.name === source && rule.version === version);
    const guard = guarded.get(source);
    const edit = sourceRules.find(
      (rule) =>
        rule.name === source &&
        rule.versions.includes(version) &&
        ((!guard && candidates.length === 0) || rule.entries.includes(entry)),
    );
    if (edit) {
      // Keep the actual ESM file in the graph. Its normal source transform
      // owns the compatibility check and the single diagnostic for that file.
      if (
        edit.requireModuleExports &&
        kind === 'require' &&
        dependencies?.requireModuleExports &&
        options.mode !== 'audit' &&
        buffer !== false &&
        pkg.source === source &&
        sourceFilter.test(resolved) &&
        edit.entries.includes(entry)
      )
        return dependencies.requireModuleExports(resolved);
      if (pkg.source === source && (!edit.needsNode || buffer !== false))
        return importCommonJS(resolved);
      return;
    }
    if (!candidates.length)
      return guard
        ? report('unsupported', guard)
        : report('skip', 'No verified rule for this version.');
    // A release can ship separate CommonJS and ESM loaders. Match the host's
    // selected file against the package-relative paths in the registry.
    const rule = candidates.find(
      (rule) => rule.entry === entry || (rule.strategy === 'bundled' && rule.replacement === entry),
    );
    if (!rule) return;
    // A browser mapping can select the JS file directly (e.g. keccak).
    // Its runtime requirements still apply, but it needs no redirect.
    if (rule.preferNode && modules === false) return;
    if (rule.needsBuffer && buffer === undefined) runtime.unverified?.(source, 'global Buffer');
    if (rule.needsStream && hasStream === undefined) runtime.unverified?.(source, 'node:stream');
    if (rule.needsBuffer && buffer === false) {
      return report(
        'unsupported',
        'The JS implementation needs global Buffer. Enable nodejs_compat.',
      );
    }
    if (rule.needsStream && hasStream === false) {
      return report(
        'unsupported',
        'The JS implementation needs node:stream. Enable nodejs_compat.',
      );
    }
    if (rule.strategy === 'bundled' && entry === rule.replacement) return importCommonJS(resolved);
    // Resolve a delegated API from the package using it. Two copies of
    // the same entry can rely on different versions of that dependency.
    let replacement = rule.replacement;
    if (
      rule.strategy === 'adapter' &&
      replacement === crcStream.native &&
      runtime.allowNative === false
    )
      replacement = crcStream.portable;
    if (rule.variant) {
      const { dependency, versions } = rule.variant;
      const manifest = lookup(dependency + '/package.json', resolved);
      const provider = manifest && packageAt(manifest, dependencies);
      if (provider && provider.name === dependency && versions.includes(provider.version))
        replacement = rule.variant.replacement;
    }
    // Built-in replacements travel with Phinbel. Never resolve these from an
    // application root or install anything while traversing the module graph.
    const target =
      rule.strategy === 'package'
        ? lookup(replacement, import.meta.filename)
        : join(rule.strategy === 'adapter' ? import.meta.dirname : pkg.dir, replacement);
    if (!target) return report('unsupported', 'Missing Phinbel dependency: ' + replacement);
    if (!statSync(target, { throwIfNoEntry: false })?.isFile()) {
      dependencies?.missingDependencies?.add(target);
      return report('unsupported', 'Expected fallback is missing: ' + rule.replacement);
    }
    dependencies?.fileDependencies?.add(target);
    const result = report('replace', rule.reason, target);
    if (result && (rule.strategy === 'bundled' || rule.strategy === 'package'))
      return importCommonJS(result) ?? result;
    return result;
  }

  // null means the host failed to resolve this import under Worker conditions.
  // Built-ins and explicit overrides can resolve without a package on disk.
  function resolve(
    source: string,
    importer: string,
    resolved?: string | null,
    kind?: ImportKind,
    dependencies?: ResolveContext,
    native = options.nodeCompat ?? workerProvides(runtime.target, runtimeSources.get(source)?.host),
  ) {
    if (!has(source)) return;
    const builtin = builtins.get(source);
    if (builtin) {
      // Respect shims, virtual modules and browser mappings selected by the host.
      if (resolved != null && !builtin.sources.includes(resolved)) return;
      if (nativeBinding(builtin.name, importer)) return;
      // With no target hint, keep the requirement of an existing node: import
      // for native-only supplements. A known plain Worker cannot load them.
      const useNative = runtime.allowNative !== false && (native ?? !builtin.portable);
      // Only a direct consumer of the verified add-on needs descriptor tracking.
      const tracked = useNative && builtin.tracked && usesFlock(importer, dependencies);
      const entry = tracked ? builtin.tracked : useNative ? builtin.native : builtin.portable;
      if (!entry) return;
      const replacement = join(
        import.meta.dirname,
        kind === 'require' && builtin.commonjs ? entry.replace(/\.js$/, '.cjs') : entry,
      );

      dependencies?.fileDependencies?.add(replacement);
      if (
        notify({
          source,
          importer,
          version: 'builtin',
          action: 'replace',
          reason: tracked
            ? 'Keep the Worker filesystem helpers and track opened files for request-local fs-ext locks.'
            : useNative
              ? builtin.nativeReason
              : builtin.reason!,
          replacement,
        })
      )
        return replacement;
      return;
    }
    const file =
      resolved === undefined && isAbsolute(importer) ? lookup(source, importer) : resolved;
    if (file && !fileId(file)) return;
    if (
      (!file || source === 'node-liblzma') &&
      !overrides.has(source) &&
      options.mode !== 'audit' &&
      (source === 'node-liblzma' || source === 'crypto-random-string'
        ? registry.builtins?.includes(source)
        : rules.some((r) => r.name === source && r.strategy === 'adapter'))
    ) {
      let recovered;
      try {
        recovered = publishedEntry(source, importer, kind, dependencies, file ?? undefined);
      } catch {
        // This probe is optional. If the manifest or entry cannot be read
        // and verified, keep the host's original resolution.
      }
      if (recovered?.replacement !== undefined) {
        const replacement = join(import.meta.dirname, recovered.replacement);
        const context = { source, importer, version: recovered.version };
        if (!statSync(replacement, { throwIfNoEntry: false })?.isFile()) {
          dependencies?.missingDependencies?.add(replacement);
          notify({
            ...context,
            action: 'unsupported',
            reason: 'Expected fallback is missing: ' + recovered.replacement,
          });
          return;
        }
        dependencies?.fileDependencies?.add(replacement);
        if (
          notify({
            ...context,
            action: 'replace',
            reason:
              'Use the legacy XZ adapter because ' + recovered.missing + ' was not installed.',
            replacement,
          })
        )
          return replacement;
        return;
      }
      if (recovered) {
        const { entry, pkg } = recovered;
        const path = relative(pkg.dir, entry).split(sep).join('/');
        if (source === 'node-liblzma' || source === 'crypto-random-string') {
          // Let the normal source transform handle the ESM entry and its
          // runtime requirements, exactly as for an import.
          if (
            sourceFilter.test(entry) &&
            sourceRules.some(
              (r) =>
                r.name === source && r.versions.includes(pkg.version) && r.entries.includes(path),
            )
          )
            return entry;
          return;
        }
        if (
          !rules.some(
            (r) =>
              r.name === source &&
              r.version === pkg.version &&
              r.entry === path &&
              r.strategy === 'adapter',
          )
        )
          return;
        return decide(source, importer, entry, pkg, kind, dependencies);
      }
    }
    if (!file) {
      if (overrides.has(source))
        return decide(source, importer, undefined, undefined, kind, dependencies);
      return;
    }
    return decide(
      source,
      importer,
      file,
      packageAt(file, dependencies),
      kind,
      dependencies,
      native,
    );
  }

  // Loader integrations receive the already-selected file instead of an import.
  function resolveEntry(file: string, kind?: EntryKind): string | undefined;
  function resolveEntry(
    file: string,
    kind: EntryKind | undefined,
    context: EntryContext,
  ): string | undefined | Promise<string | undefined>;
  function resolveEntry(file: string, kind?: EntryKind, context: EntryContext = {}) {
    if (!names.size || !fileId(file)) return;
    const pkg = packageAt(file, context.dependencies);
    if (!pkg || !has(pkg.source) || builtins.has(pkg.source)) return;
    const select = () => {
      if (context.skip?.()) return;
      return decide(pkg.source, file, file, pkg, kind, context.dependencies);
    };
    if (overrides.has(pkg.source) || unsupported.has(pkg.source) || guarded.has(pkg.source)) {
      const { ordinary, cached } = serverEntries(context.resolveExtensions);
      const entries = context.cacheComponents ? cached : ordinary;
      const isEntry = entries.some((resolve) => {
        try {
          return resolve(pkg.dir, pkg.source, context.dependencies) === file;
        } catch {
          return false;
        }
      });
      if (!isEntry) {
        // A project alias or tsconfig can select a different entry. Allow
        // any source format when the host confirms this exact root file.
        return context.resolveRoot?.(pkg.dir, pkg.source).then(
          (selected) => (selected === file ? select() : undefined),
          () => undefined,
        );
      }
    }
    return select();
  }
  return { has, resolve, resolveEntry, transform };
}
