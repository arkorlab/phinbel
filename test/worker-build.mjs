import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';

const cli = join(import.meta.dirname, '../dist/cli.js');

export async function build(t, code, nodeCompat = true) {
  const root = await mkdtemp(join(import.meta.dirname, 'worker-modules-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, 'worker.mjs'), code);
  if (!nodeCompat) await writeFile(join(root, 'phinbel.json'), JSON.stringify({ nodeCompat }));
  const { stdout } = await promisify(execFile)(
    process.execPath,
    [cli, 'build', 'worker.mjs', '-o', 'out.mjs', '--strict', '--json'],
    { cwd: root },
  );
  const { findings, errors } = JSON.parse(stdout);
  assert.deepEqual(errors, []);
  const modules = {};
  for (const name of await readdir(root)) {
    if (name.endsWith('.wasm'))
      modules[name] = { type: 'wasm', contents: await readFile(join(root, name)) };
  }
  return { code: await readFile(join(root, 'out.mjs'), 'utf8'), findings, modules };
}
