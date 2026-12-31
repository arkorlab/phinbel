import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { parse as parseJSONC, type ParseError } from 'jsonc-parser';
import { parse as parseTOML } from 'smol-toml';

function enabled(flags: unknown = [], date: unknown) {
  if (!Array.isArray(flags)) return;
  const value = date instanceof Date ? date.toISOString() : date;
  const valid =
    typeof value === 'string' &&
    /^\d{4}-\d{2}-\d{2}$/.test(value) &&
    new Date(value).toISOString().startsWith(value);
  // From this date workerd enables both modes by default, with separate
  // opt-outs. Either mode provides the node: namespace.
  const byDefault = valid && value >= '2026-08-04';
  const compat =
    flags.includes('nodejs_compat') || (byDefault && !flags.includes('no_nodejs_compat'));
  const v2 =
    flags.includes('nodejs_compat_v2') || (byDefault && !flags.includes('no_nodejs_compat_v2'));
  if (!compat && !v2) return valid ? { node: false, fs: false, zlib: false } : undefined;
  // On older dates even v2 can expose zlib stubs that throw on first use.
  // Buffer, events and the other built-ins still use the native runtime.
  return {
    node: true,
    // The filesystem is implied by nodejs_compat, not by v2 alone.
    fs:
      !flags.includes('disable_nodejs_fs_module') &&
      (flags.includes('enable_nodejs_fs_module') || (compat && valid && value >= '2025-09-15')),
    zlib:
      !flags.includes('no_nodejs_zlib') &&
      (flags.includes('nodejs_zlib') || (valid && value >= '2024-09-23')),
  };
}

// The CLI builds a single Worker and has no --env selection. Infer a native
// target only from one local, declarative config whose environments agree.
// Avoid importing project code or looking in a parent workspace.
export function wranglerTarget(root: string) {
  const files = ['wrangler.json', 'wrangler.jsonc', 'wrangler.toml']
    .map((file) => join(root, file))
    .filter((file) => existsSync(file));
  if (files.length !== 1) return;
  const [path] = files;
  try {
    const data = readFileSync(path, 'utf8');
    const errors: ParseError[] = [];
    const config = path.endsWith('.toml')
      ? parseTOML(data)
      : parseJSONC(data, errors, { allowTrailingComma: true });
    if (errors.length) return;
    const target = enabled(config?.compatibility_flags, config?.compatibility_date);
    if (!target) return;
    for (const env of Object.values(config.env ?? {})) {
      if (!env || typeof env !== 'object') return;
      const local = enabled(
        'compatibility_flags' in env ? env.compatibility_flags : config.compatibility_flags,
        'compatibility_date' in env ? env.compatibility_date : config.compatibility_date,
      );
      if (!local) return;
      target.node &&= local.node;
      target.fs &&= local.fs;
      target.zlib &&= local.zlib;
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

export function provides(target: ReturnType<typeof wranglerTarget>, host?: string) {
  if (!target) return;
  if (filesystem(host)) return target.fs;
  if (host === 'node:zlib') return target.zlib;
  return target.node;
}
