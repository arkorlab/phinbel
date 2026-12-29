import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { parse as parseJSONC, type ParseError } from 'jsonc-parser';
import { parse as parseTOML } from 'smol-toml';

function enabled(flags: unknown) {
  return Array.isArray(flags) && flags.includes('nodejs_compat');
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
    if (errors.length || !enabled(config?.compatibility_flags)) return false;
    return Object.values(config.env ?? {}).every(
      (env) =>
        env &&
        typeof env === 'object' &&
        (!('compatibility_flags' in env) || enabled(env.compatibility_flags)),
    );
  } catch {
    // Wrangler is optional. Leave its validation and diagnostics to Wrangler.
    return false;
  }
}
