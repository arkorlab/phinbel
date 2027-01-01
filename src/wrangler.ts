import { closeSync, existsSync, openSync, readFileSync, readSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';

import type { ParseError } from 'jsonc-parser';

const require = createRequire(import.meta.url);
const features = ['nodeCompat', 'globalBuffer', 'fs', 'zlib'] as const;
export type WorkerTarget = Record<(typeof features)[number], boolean | undefined>;

function capabilities(flags: string[], since: (date: string) => boolean): WorkerTarget {
  // From this date workerd enables both modes by default, with separate
  // opt-outs. Either mode provides the node: namespace.
  const byDefault = since('2026-08-04');
  const compat =
    flags.includes('nodejs_compat') || (byDefault && !flags.includes('no_nodejs_compat'));
  const v2 =
    flags.includes('nodejs_compat_v2') || (byDefault && !flags.includes('no_nodejs_compat_v2'));
  // v1 exposes node: modules without installing Buffer on globalThis.
  // On modern dates nodejs_compat also enables v2 unless explicitly disabled.
  const nodeCompat = compat || v2;
  const globalBuffer =
    v2 || (compat && !flags.includes('no_nodejs_compat_v2') && since('2024-09-23'));
  return {
    nodeCompat,
    globalBuffer,
    // The filesystem is implied by nodejs_compat, not by v2 alone.
    fs:
      nodeCompat &&
      !flags.includes('disable_nodejs_fs_module') &&
      (flags.includes('enable_nodejs_fs_module') || (compat && since('2025-09-15'))),
    // On older dates even v2 can expose zlib stubs that throw on first use.
    zlib:
      nodeCompat &&
      !flags.includes('no_nodejs_zlib') &&
      (flags.includes('nodejs_zlib') || since('2024-09-23')),
  };
}

function enabled(flags: unknown = [], date: unknown): WorkerTarget | undefined {
  if (
    !Array.isArray(flags) ||
    !flags.every((flag) => typeof flag === 'string' && /^[\w:-]+$/.test(flag)) ||
    flags.some((flag) => flags.includes('no_' + flag))
  )
    return;
  if (date === undefined) {
    // Each cutoff only enables features. Keep the guarantees that hold both
    // before the first cutoff and after the last, without guessing a date.
    const early = capabilities(flags, () => false);
    const late = capabilities(flags, () => true);
    for (const key of features) {
      if (early[key] !== late[key]) early[key] = undefined;
    }
    return early;
  }
  const value = date instanceof Date ? date.toISOString() : date;
  if (
    typeof value !== 'string' ||
    !/^\d{4}-\d{2}-\d{2}$/.test(value) ||
    !new Date(value).toISOString().startsWith(value)
  )
    return;
  return capabilities(flags, (cutoff) => value >= cutoff);
}

function intersect(target: WorkerTarget, local: WorkerTarget) {
  // One known absence rules out a feature. Otherwise every target must
  // confirm it before we can rely on it.
  for (const key of features) {
    if (target[key] === true || local[key] === false) target[key] = local[key];
  }
  return target;
}

const wranglerFiles = ['wrangler.json', 'wrangler.jsonc', 'wrangler.toml'];

// The CLI builds a single Worker and has no --env selection. Infer a native
// target only from one local, declarative config whose environments agree.
// Avoid importing project code or looking in a parent workspace.
export function wranglerTarget(root: string) {
  const files = wranglerFiles.map((file) => join(root, file)).filter((file) => existsSync(file));
  if (files.length !== 1) return;
  const [path] = files;
  try {
    const data = readFileSync(path, 'utf8');
    const errors: ParseError[] = [];
    const config = path.endsWith('.toml')
      ? (require('smol-toml') as typeof import('smol-toml')).parse(data)
      : (require('jsonc-parser') as typeof import('jsonc-parser')).parse(data, errors, {
          allowTrailingComma: true,
        });
    if (errors.length || !config || typeof config !== 'object' || Array.isArray(config)) return;
    if (config.compatibility_date === undefined && config.compatibility_flags === undefined) return;
    const target = enabled(config?.compatibility_flags, config?.compatibility_date);
    if (!target) return;
    for (const env of Object.values(config.env ?? {})) {
      if (!env || typeof env !== 'object') return;
      const local = enabled(
        'compatibility_flags' in env ? env.compatibility_flags : config.compatibility_flags,
        'compatibility_date' in env ? env.compatibility_date : config.compatibility_date,
      );
      if (!local) return;
      intersect(target, local);
    }
    return target;
  } catch {
    // Wrangler is optional. Leave its validation and diagnostics to Wrangler.
    return;
  }
}

// Only the exact fs entries depend on the separately gated VFS.
export function filesystem(id?: string) {
  return id === 'node:fs' || id === 'node:fs/promises';
}

export function provides(target: WorkerTarget | undefined, host?: string) {
  if (!target) return;
  if (filesystem(host)) return target.fs;
  if (host === 'node:zlib') return target.zlib;
  return target.nodeCompat;
}

// A direct command with dynamic settings (null) must not fall through to
// cached types. An unrelated script (undefined) says nothing about the target.
function scriptTarget(path: string) {
  const scripts = JSON.parse(readFileSync(path, 'utf8')).scripts;
  if (!scripts || typeof scripts !== 'object') return;
  const targets: WorkerTarget[] = [];
  for (const value of Object.values(scripts)) {
    if (typeof value !== 'string') continue;
    const command = value.trim().replace(/(["'])([\w.,:-]+)\1/g, '$2');
    if (
      !/^(?:(?:npx|pnpm(?: exec)?|yarn|bunx) )?wrangler (?:dev|deploy|publish|versions upload|pages dev) /.test(
        command,
      )
    )
      continue;
    if (!command.includes('--compatibility-')) continue;
    if (!/^[\w./:=,@ -]+$/.test(command)) return null;
    const args = command.split(/ +/);
    if (args.some((arg) => /^(?:--config|-c|--cwd|--env|-e)(?:=|$)/.test(arg) || arg === '--'))
      return null;
    const flags: string[] = [];
    let date: string | undefined;
    for (let i = 0; i < args.length; i++) {
      const match = /^--compatibility-(date|flags?)(?:=(.*))?$/.exec(args[i]);
      if (!match) continue;
      const arg = match[2] ?? args[++i];
      if (!arg || arg.startsWith('-')) return null;
      if (match[1] === 'date') {
        if (date) return null;
        date = arg;
      } else {
        flags.push(...arg.split(','));
        while (args[i + 1] && !args[i + 1].startsWith('-')) flags.push(...args[++i].split(','));
      }
    }
    if (!date && !flags.length) continue;
    const target = enabled(flags, date);
    if (!target) return null;
    targets.push(target);
  }
  return targets.length ? targets.reduce(intersect) : undefined;
}

// Runtime types carry the actual workerd date and flags in a generated
// header. Never infer compatibility from @types/node, a reference directive,
// installed dependencies, or the Node process running the build.
function typesTarget(root: string) {
  const targets: WorkerTarget[] = [];
  for (const name of ['worker-configuration.d.ts', '.cloudflare/types/index.d.ts']) {
    const path = join(root, name);
    if (!existsSync(path)) continue;
    const fd = openSync(path, 'r');
    try {
      const data = Buffer.alloc(16384);
      const size = readSync(fd, data);
      // Don't treat a flag truncated at the read boundary as a complete header.
      const end = size < data.length ? size : Math.max(0, data.lastIndexOf(10));
      const header = data.toString('utf8', 0, end);
      const pattern =
        /^\/\/ Runtime types generated with workerd@\d+\.\d+\.\d+ (\d{4}-\d{2}-\d{2})(?: ([\w:,-]+))?\r?$/gm;
      for (const [, date, flags] of header.matchAll(pattern)) {
        const target = enabled(flags?.split(','), date);
        if (!target) return;
        targets.push(target);
      }
    } finally {
      closeSync(fd);
    }
  }
  return targets.length ? targets.reduce(intersect) : undefined;
}

export function workerTarget(
  root: string,
  prefer: 'wrangler' | 'cloudflare' = 'wrangler',
): WorkerTarget | undefined {
  // Cloudflare Vite uses cloudflare.config.ts even if an old Wrangler file
  // remains after migration. Don't fall through a dynamic config to stale types.
  const config = join(root, 'cloudflare.config.ts');
  const cloudflare = existsSync(config);
  if (
    (!cloudflare || prefer === 'wrangler') &&
    wranglerFiles.some((name) => existsSync(join(root, name)))
  )
    return wranglerTarget(root);
  try {
    if (cloudflare) {
      const readWorker =
        require('./cloudflare-config.cjs') as typeof import('./cloudflare-config.cjs');
      const worker = readWorker(readFileSync(config, 'utf8'));
      return worker && enabled(worker.flags, worker.date);
    }
    const manifest = join(root, 'package.json');
    const scripted = existsSync(manifest) ? scriptTarget(manifest) : undefined;
    return scripted === undefined ? typesTarget(root) : (scripted ?? undefined);
  } catch {
    // Optional project metadata is not a reason to fail a build.
    return;
  }
}
