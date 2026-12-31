import assert from 'node:assert/strict';
import test from 'node:test';

import { build, checkWorker } from './worker-build.mjs';
import { request } from './workerd.mjs';

test('rolldown/parseAst only bundles the Oxc parser and reports bad input', async (t) => {
  const { code, modules } = await build(
    t,
    `
    import assert from 'node:assert/strict';
    import {parseAst,parseAstAsync} from 'rolldown/parseAst';
    export default {async fetch(){
      const source='const answer=6*7;';
      const tree=parseAst(source);
      assert.equal(tree.body[0].declarations[0].init.operator,'*');
      assert.deepEqual((await parseAstAsync(source)).body,tree.body);
      assert.throws(()=>parseAst('const ;'));
      return new Response('ok');
    }};
  `,
  );
  assert.equal(Object.keys(modules).length, 1);
  assert.match(Object.keys(modules)[0], /^parser\.wasm32-wasip1-/);
  assert.deepEqual(await request(code, [], '2026-12-17', modules), { status: 200, body: 'ok' });
});

test('Vite and its Tailwind plugin use Oxc in a Worker', (t) =>
  checkWorker(
    t,
    "import {transformWithOxc} from 'vite';import tailwind from '@tailwindcss/vite';",
    `
    const ts='export const name: string="example"';
    const result=await transformWithOxc(ts,'item.ts');
    assert.ok(result.code.includes('example'));
    assert.doesNotMatch(result.code,/: string/);
    assert.ok(result.map.mappings);
    await assert.rejects(transformWithOxc('const ;','bad.ts'));
    assert.ok(tailwind().some(p=>p.name.includes('tailwindcss')));
  `,
    /transform\.wasm32-wasip1-/,
  ));

test('Vitest resolves configuration without running its native test pool', (t) =>
  checkWorker(
    t,
    "import fs from 'node:fs';import {resolveConfig} from 'vitest/node';",
    `
    const root=fs.mkdtempSync('/tmp/app');
    const config=await resolveConfig({root,config:false,watch:false},{configFile:false,root});
    assert.equal(config.root,root);
    assert.equal(config.test.watch,false);
    assert.equal(config.mode,'test');
  `,
  ));

test('Vite Node executes a trusted module including an asynchronous dependency', (t) =>
  checkWorker(
    t,
    "import {ViteNodeRunner} from 'vite-node/client';",
    `
    const runner=new ViteNodeRunner({
      root:'/tmp',
      resolveId:async id=>({id}),
      fetchModule:async id=>({code:id.endsWith('main.js')?
        '__vite_ssr_exports__.result=(await __vite_ssr_import__("/tmp/dep.js")).value*3;':
        '__vite_ssr_exports__.value=14;'}),
    });
    const ns=await runner.executeId('/tmp/main.js');
    assert.equal(ns.result,42);
  `,
  ));
