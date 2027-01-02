import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';

import { requests } from './workerd.mjs';

const cli = join(import.meta.dirname, '../dist/cli.js');

export async function build(
  t,
  code,
  nodeCompat = true,
  files = {},
  directory = import.meta.dirname,
) {
  const root = await mkdtemp(join(directory, 'worker-modules-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, 'worker.mjs'), code);
  for (const [file, source] of Object.entries(files)) await writeFile(join(root, file), source);
  if (!nodeCompat) await writeFile(join(root, 'phinbel.json'), JSON.stringify({ nodeCompat }));
  const { stdout } = await promisify(execFile)(
    process.execPath,
    [cli, 'build', 'worker.mjs', '-o', 'out.mjs', '--strict', '--json'],
    { cwd: root },
  );
  const { findings, errors } = JSON.parse(stdout);
  assert.deepEqual(errors, []);
  return {
    code: await readFile(join(root, 'out.mjs'), 'utf8'),
    findings,
    modules: await wasmModules(root),
  };
}

export async function wasmModules(root) {
  const modules = {};
  for (const name of await readdir(root)) {
    if (name.endsWith('.wasm'))
      modules[name] = { type: 'wasm', contents: await readFile(join(root, name)) };
  }
  return modules;
}

// Issue two requests in one isolate, with a fresh Worker filesystem for each.
export async function checkWorker(t, imports, body, wasm, files, directory) {
  const { code, modules } = await build(
    t,
    `
    import assert from 'node:assert/strict';
    ${imports}
    export default {async fetch() {
      ${body}
      return new Response("ok");
    }};
  `,
    true,
    files,
    directory,
  );
  if (wasm)
    assert.ok(
      Object.keys(modules).some((name) => wasm.test(name)),
      String(wasm),
    );
  for (const result of await requests(code, [], '2026-12-17', modules)) {
    assert.deepEqual(result, { status: 200, body: 'ok' });
  }
}

// A module first imported during fetch cannot rely on startup code generation.
export async function checkDeferredWorker(t, source, directory) {
  const { code, modules } = await build(t, source, true, {}, directory);
  const entry = `export default {async fetch(...args) {
    const {default: worker} = await import('./worker.mjs');
    return worker.fetch(...args);
  }};`;
  const responses = await requests(entry, ['disallow_eval_during_startup'], '2026-12-17', {
    ...modules,
    'worker.mjs': { type: 'esm', contents: code },
  });
  for (const result of responses) assert.deepEqual(result, { status: 200, body: 'ok' });
}
