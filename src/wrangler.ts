import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { parse as parseJSONC, type ParseError } from 'jsonc-parser';
import { parse as parseTOML } from 'smol-toml';

function enabled(flags: unknown = [], date: unknown) {
  if (!Array.isArray(flags) || flags.includes('no_nodejs_zlib')) return false;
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
  // On older dates even v2 can expose zlib stubs that throw on first use.
  return (compat || v2) && (flags.includes('nodejs_zlib') || (valid && value >= '2024-09-23'));
}

// The CLI builds a single Worker and has no --env selection. Infer a native
// target only from one local, declarative config whose environments agree.
// Avoid importing project code or looking in a parent workspace.
export function wranglerNodeCompat(root: string) {
  const files = ['wrangler.json', 'wrangler.jsonc', 'wrangler.toml']
    .map((file) => join(root, file))
    .filter((file) => existsSync(file));
  if (files.length !== 1) return false;
  const [path] = files;
  try {
    const data = readFileSync(path, 'utf8');
    const errors: ParseError[] = [];
    const config = path.endsWith('.toml')
      ? parseTOML(data)
      : parseJSONC(data, errors, { allowTrailingComma: true });
    if (errors.length || !enabled(config?.compatibility_flags, config?.compatibility_date))
      return false;
    return Object.values(config.env ?? {}).every(
      (env) =>
        env &&
        typeof env === 'object' &&
        enabled(
          'compatibility_flags' in env ? env.compatibility_flags : config.compatibility_flags,
          'compatibility_date' in env ? env.compatibility_date : config.compatibility_date,
        ),
    );
  } catch {
    // Wrangler is optional. Leave its validation and diagnostics to Wrangler.
    return false;
  }
}
