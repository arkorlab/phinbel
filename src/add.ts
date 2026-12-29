import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

import { spawnSync } from 'cross-spawn';

import type { Options } from './core.js';
import { replacementPackages } from './replacements.js';

const locks = {
  npm: ['package-lock.json', 'npm-shrinkwrap.json'],
  pnpm: ['pnpm-lock.yaml', 'pnpm-workspace.yaml'],
  yarn: ['yarn.lock'],
  bun: ['bun.lock', 'bun.lockb'],
};
type Manager = keyof typeof locks;
type Manifest = {
  name?: string;
  packageManager?: string;
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
};

function readManifest(root: string) {
  const path = join(root, 'package.json');
  try {
    const raw = readFileSync(path, 'utf8');
    const pkg: Manifest = JSON.parse(raw);
    if (!pkg || typeof pkg !== 'object' || Array.isArray(pkg))
      throw new Error('Expected an object');
    return { pkg, path, raw };
  } catch (error) {
    throw new Error('Cannot read ' + path + ': ' + String(error));
  }
}

function manager(name: string) {
  if (!Object.hasOwn(locks, name))
    throw new Error('Specify --package-manager npm, pnpm, yarn or bun');
  return name as Manager;
}

function detectManager(root: string, pkg: Manifest): Manager {
  // Workspace packages commonly share a lockfile and manager at the repo root.
  for (let dir = root; ; dir = dirname(dir)) {
    const manifest =
      dir === root ? pkg : existsSync(join(dir, 'package.json')) && readManifest(dir).pkg;
    if (manifest && manifest.packageManager) return manager(manifest.packageManager.split('@')[0]);
    const found = Object.entries(locks).filter(([, files]) =>
      files.some((file) => existsSync(join(dir, file))),
    );
    if (found.length > 1) throw new Error('Multiple lockfiles found. Specify --package-manager');
    if (found.length) return manager(found[0][0]);
    if (dirname(dir) === dir || existsSync(join(dir, '.git'))) return 'pnpm';
  }
}

function run(root: string, pm: Manager, args: string[]) {
  // Package managers on Windows often resolve to .cmd shims.
  const result = spawnSync(pm, args, {
    cwd: root,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    maxBuffer: 16 * 1024 * 1024,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    const reason = result.stderr.trim() || result.stdout.trim() || result.signal || result.status;
    throw new Error(pm + ' failed: ' + reason);
  }
  return result.stdout.trim();
}

function install(root: string, pm: Manager, packages: string[]) {
  const add = packages.length > 0;
  const args = [add && pm !== 'npm' ? 'add' : 'install'];
  if (pm === 'npm') args.push('--no-audit', '--no-fund');
  // A promotion also changes the importer in pnpm-lock.yaml. CI defaults
  // to a frozen install, even though add explicitly requests a lock update.
  if (!add && pm === 'pnpm') args.push('--no-frozen-lockfile');
  if (add && (pm === 'npm' || pm === 'pnpm')) args.push('--save-prod');
  if (add && pm === 'pnpm' && existsSync(join(root, 'pnpm-workspace.yaml'))) {
    args.push('--workspace-root');
  }
  if (pm === 'yarn' && !run(root, pm, ['--version']).startsWith('1.')) {
    args.push('--mode=skip-build');
  } else {
    args.push('--ignore-scripts');
    if (add && pm === 'yarn') args.push('--ignore-workspace-root-check');
  }
  run(root, pm, [...args, ...packages]);
}

export async function addReplacements(options: Options, dryRun: boolean, requested?: string) {
  const root = resolve(options.root ?? process.cwd());
  const { pkg, path, raw } = readManifest(root);
  const packageManager = requested === undefined ? detectManager(root, pkg) : manager(requested);
  const packages: string[] = [];
  const skipped: string[] = [];
  const added: string[] = [];
  const errors: string[] = [];
  const report = { command: 'add', root, packageManager, dryRun, packages, skipped, added, errors };
  try {
    const missing: string[] = [];
    const runtime = new Set(
      [pkg.dependencies, pkg.optionalDependencies, pkg.peerDependencies].flatMap((section) =>
        Object.keys(section ?? {}),
      ),
    );
    const declared = new Set([...runtime, ...Object.keys(pkg.devDependencies ?? {})]);
    for (const name of await replacementPackages(options, root, declared)) {
      if (name === pkg.name || runtime.has(name)) {
        skipped.push(name);
        continue;
      }
      packages.push(name);
      // Yarn add leaves existing devDependencies in place. Move the original
      // spec verbatim for every manager, including workspace and file ranges.
      if (pkg.devDependencies && Object.hasOwn(pkg.devDependencies, name)) {
        (pkg.dependencies ??= {})[name] = pkg.devDependencies[name];
        delete pkg.devDependencies[name];
      } else missing.push(name);
    }
    if (dryRun || !packages.length) return report;

    let staged: string | undefined;
    if (missing.length !== packages.length) {
      const indent = raw.match(/\n([ \t]+)"/)?.[1];
      const eol = raw.includes('\r\n') ? '\r\n' : '\n';
      staged =
        JSON.stringify(pkg, null, indent).replaceAll('\n', eol) + (raw.endsWith('\n') ? eol : '');
      if (readFileSync(path, 'utf8') !== raw) throw new Error('package.json changed during add');
      writeFileSync(path, staged);
    }
    try {
      install(root, packageManager, missing);
    } catch (error) {
      // Undo only our own edit. Never overwrite changes made by another tool.
      if (staged && readFileSync(path, 'utf8') === staged) writeFileSync(path, raw);
      throw error;
    }
    const saved = readManifest(root).pkg.dependencies ?? {};
    for (const name of packages) {
      if (Object.hasOwn(saved, name)) added.push(name);
      else errors.push(packageManager + ' did not save ' + name + ' in dependencies');
    }
  } catch (error) {
    errors.push(error instanceof Error ? error.message : String(error));
  }
  return report;
}
