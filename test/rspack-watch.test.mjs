import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { runInNewContext } from 'node:vm';

import { rspack } from '@rspack/core';
import phinbel from 'phinbel';

test('Rspack watch picks up a newly created higher-priority override', async (t) => {
  const root = await mkdtemp(join(import.meta.dirname, 'bundlers-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const entry = join(root, 'worker.js');
  await writeFile(join(root, 'package.json'), '{}');
  await writeFile(entry, "import value from 'source'; globalThis.result = value");
  const dir = join(root, 'adapters');
  await mkdir(dir);
  const preferred = join(dir, 'shim.js');
  await writeFile(join(dir, 'shim.ts'), "export default 'typescript'");

  const output = join(root, 'dist');
  const compiler = rspack({
    context: root,
    mode: 'development',
    devtool: false,
    target: 'webworker',
    entry,
    output: { path: output, filename: 'worker.js' },
    plugins: [phinbel.rspack({ root, overrides: { source: './adapters/shim' } })],
  });
  let next = Promise.withResolvers();
  // Only real files should trigger this test. Virtual entries do not exist on disk.
  const watching = compiler.watch({ ignored: /[\\/]\.phinbel[\\/]/ }, (error, stats) => {
    if (error) return next.reject(error);
    if (stats.hasErrors())
      return next.reject(new Error(stats.toString({ all: false, errors: true })));
    // Rspack releases the compilation's native sets as soon as another build starts.
    next.resolve({
      missing: stats.compilation.missingDependencies.has(preferred),
      present: stats.compilation.fileDependencies.has(preferred),
    });
  });
  async function check(expected) {
    const timeout = setTimeout(() => next.reject(new Error('Rspack watch timed out')), 20_000);
    const dependencies = await next.promise.finally(() => clearTimeout(timeout));
    next = Promise.withResolvers();
    const scope = {};
    runInNewContext(await readFile(join(output, 'worker.js'), 'utf8'), scope);
    assert.equal(scope.result, expected);
    return dependencies;
  }
  try {
    const initial = await check('typescript');
    assert.ok(initial.missing);
    // Rely on the actual filesystem event, leaving the original .ts file intact.
    await writeFile(preferred, "export default 'javascript'");
    const updated = await check('javascript');
    assert.ok(updated.present);
  } finally {
    await promisify(watching.close.bind(watching))();
    await promisify(compiler.close.bind(compiler))();
  }
});
