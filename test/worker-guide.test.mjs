import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

import { build } from './worker-build.mjs';
import { request } from './workerd.mjs';

test('both Worker guides use the same runnable prepared statement and module layout', async (t) => {
  const examples = await Promise.all(
    ['workers.md', 'workers.ja.md'].map(async (file) => {
      const contents = await readFile(new URL('../docs/' + file, import.meta.url), 'utf8');
      const blocks = [...contents.matchAll(/```(js|json|sh)\n([\s\S]*?)\n```/g)];
      return Object.fromEntries(blocks.map(([, language, example]) => [language, example]));
    }),
  );
  assert.deepEqual(examples[0], examples[1]);
  const { js, json, sh } = examples[0];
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
  const result = await request(
    code,
    config.compatibility_flags ?? [],
    config.compatibility_date,
    modules,
  );
  assert.equal(result.status, 200);
  assert.deepEqual(JSON.parse(result.body), { name: 'WORKER' });
});
