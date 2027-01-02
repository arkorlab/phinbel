import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

import { build } from './worker-build.mjs';
import { requests } from './workerd.mjs';

test('both Worker guides use the same runnable prepared statement and module layout', async (t) => {
  const examples = await Promise.all(
    ['workers.md', 'workers.ja.md'].map(async (file) => {
      const contents = await readFile(new URL('../docs/' + file, import.meta.url), 'utf8');
      const blocks = [...contents.matchAll(/```(js|json|sh)\n([\s\S]*?)\n```/g)];
      return blocks.map(([, language, example]) => [language, example]);
    }),
  );
  assert.deepEqual(examples[0], examples[1]);
  // The second JS block is a separate entry that imports the first one.
  // Building it as worker.mjs would cause the handler to call itself.
  assert.deepEqual(
    examples[0].map(([language]) => language),
    ['js', 'json', 'sh', 'js'],
  );
  const [js, json, sh, entry] = examples[0].map(([, source]) => source);
  assert.match(js, /from 'better-sqlite3'/);
  assert.match(entry, /import\('\.\/worker\.mjs'\)/);
  const config = JSON.parse(json);
  assert.ok(sh.includes('-o ' + config.main));
  assert.equal(config.no_bundle, true);
  assert.equal(config.find_additional_modules, true);
  assert.ok(
    config.rules.some(
      (r) => r.type === 'CompiledWasm' && r.globs.includes('**/*.wasm') && r.fallthrough === false,
    ),
  );
  const { code, modules } = await build(t, js, true, { 'wrangler.jsonc': json });
  for (const [main, assets] of [
    [code, modules],
    [entry, { ...modules, 'worker.mjs': { type: 'esm', contents: code } }],
  ]) {
    const results = await requests(
      main,
      config.compatibility_flags ?? [],
      config.compatibility_date,
      assets,
    );
    for (const result of results) {
      assert.equal(result.status, 200);
      assert.deepEqual(JSON.parse(result.body), { name: 'WORKER' });
    }
  }
});
