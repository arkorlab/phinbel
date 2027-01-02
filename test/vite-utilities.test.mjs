import assert from 'node:assert/strict';
import test from 'node:test';

import { build, checkWorker } from './worker-build.mjs';
import { request } from './workerd.mjs';

// Count the 64 MiB Oxc memories in the test isolate, including allocations
// during module evaluation. Merely bundling several Wasm files is fine.
const trackMemory = {
  'track.mjs': `
    export const large=[];
    WebAssembly.Memory=new Proxy(WebAssembly.Memory,{
      construct(target,args,receiver) {
        const memory=Reflect.construct(target,args,receiver);
        if(memory.buffer.byteLength>=60*1024*1024)large.push(memory.buffer.byteLength);
        return memory;
      }
    });`,
};

test('rolldown/parseAst only bundles the Oxc parser and reports bad input', async (t) => {
  const { code, modules } = await build(
    t,
    `
    import assert from 'node:assert/strict';
    import {large} from './track.mjs';
    import {parseAst,parseAstAsync} from 'rolldown/parseAst';
    assert.equal(large.length,0);
    export default {async fetch(){
      const source='const answer=6*7;';
      const tree=parseAst(source);
      assert.equal(tree.body[0].declarations[0].init.operator,'*');
      assert.deepEqual((await parseAstAsync(source)).body,tree.body);
      assert.throws(()=>parseAst('const ;'));
      assert.deepEqual(large,[64*1024*1024]);
      return new Response('ok');
    }};
  `,
    true,
    trackMemory,
  );
  assert.equal(Object.keys(modules).length, 1);
  assert.match(Object.keys(modules)[0], /^parser\.wasm32-wasip1-/);
  assert.deepEqual(await request(code, [], '2026-12-17', modules), { status: 200, body: 'ok' });
});

test('Vite and Tailwind initialize only the Oxc module used by the Worker', (t) =>
  checkWorker(
    t,
    `import {large} from './track.mjs';
     import {transformWithOxc} from 'vite';
     import tailwind from '@tailwindcss/vite';
     const plugins=tailwind();
     assert.equal(large.length,0);`,
    `
    assert.ok(plugins.some(p=>p.name.includes('tailwindcss')));
    const ts='export const name: string="example"';
    const result=await transformWithOxc(ts,'item.ts');
    assert.ok(result.code.includes('example'));
    assert.doesNotMatch(result.code,/: string/);
    assert.ok(result.map.mappings);
    await assert.rejects(transformWithOxc('const ;','bad.ts'));
    assert.deepEqual(large,[64*1024*1024]);
  `,
    /transform\.wasm32-wasip1-/,
    trackMemory,
  ));

test('Rolldown defers the resolver until construction and shares its binding across requests', (t) =>
  checkWorker(
    t,
    `import {large} from './track.mjs';
     import fs from 'node:fs';
     import {ResolverFactory} from 'rolldown/experimental';
     assert.equal(large.length,0);`,
    `
    const dir=fs.mkdtempSync('/tmp/resolver-');
    fs.writeFileSync(dir+'/index.ts','export default 42');
    const resolver=new ResolverFactory({extensions:['.ts']});
    assert.ok(resolver instanceof ResolverFactory);
    assert.equal(resolver.sync(dir,'./index').path,dir+'/index.ts');
    assert.ok(ResolverFactory.default() instanceof ResolverFactory);
    assert.ok(resolver.cloneWithOptions({}) instanceof ResolverFactory);
    assert.deepEqual(large,[64*1024*1024]);
  `,
    /resolver\.wasm32-wasi-/,
    trackMemory,
  ));

test('Vitest resolves configuration without running its native test pool', (t) =>
  checkWorker(
    t,
    "import {large} from './track.mjs';import fs from 'node:fs';import {resolveConfig} from 'vitest/node';",
    `
    const root=fs.mkdtempSync('/tmp/app');
    const config=await resolveConfig({root,config:false,watch:false},{configFile:false,root});
    assert.equal(config.root,root);
    assert.equal(config.test.watch,false);
    assert.equal(config.mode,'test');
    assert.ok(large.length<=1);
  `,
    undefined,
    trackMemory,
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
