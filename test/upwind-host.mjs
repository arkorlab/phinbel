import { cp, mkdir, mkdtemp, rm, symlink } from 'node:fs/promises';
import { join } from 'node:path';
import { after } from 'node:test';
import { pathToFileURL } from 'node:url';

// Upwind #955 is newer than the published adapter. Run the actual workspace
// entry points from the same revision as the public declarations. Node strips
// TypeScript in linked workspaces but skips files inside node_modules.
export const upwindRoot = await mkdtemp(join(import.meta.dirname, '../upwind-fixture-'));
after(() => rm(upwindRoot, { recursive: true, force: true }));
const scope = join(upwindRoot, 'node_modules/@stayingupwind');
await mkdir(scope, { recursive: true });
// Use Upwind's pinned bundler for its deployment output.
await symlink(
  join(import.meta.dirname, '../node_modules/upwind-rolldown'),
  join(upwindRoot, 'node_modules/rolldown'),
  'junction',
);
for (const name of ['core', 'runtime', 'adapter']) {
  const source = join(import.meta.dirname, '../node_modules/upwind-source/packages', name);
  const dir = join(upwindRoot, name);
  await cp(join(source, 'src'), join(dir, 'src'), { recursive: true });
  await cp(join(source, 'package.json'), join(dir, 'package.json'));
  await symlink(dir, join(scope, name), 'junction');
}

export const { createAdapter } = await import(
  pathToFileURL(join(upwindRoot, 'adapter/src/index.ts'))
);
