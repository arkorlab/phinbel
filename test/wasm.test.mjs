import assert from 'node:assert/strict';
import test from 'node:test';

import { build } from './worker-build.mjs';
import { request } from './workerd.mjs';

async function run(t, source, count, plain = false) {
  const { code, modules } = await build(t, source, !plain);
  assert.equal(Object.keys(modules).length, count);
  for (const asset of Object.values(modules)) assert.ok(WebAssembly.validate(asset.contents));
  assert.doesNotMatch(code, /data:application\/wasm;name=phinbel/);
  const response = await request(code, [], plain ? '2025-10-01' : '2026-12-17', modules);
  assert.deepEqual(response, { status: 200, body: 'ok' });
  return { code, modules };
}

test('bundler, CJS and web Wasm loaders preserve their compression formats', async (t) => {
  await run(
    t,
    `
    import ready from 'brotli-wasm';
    import * as zstd from '@bokuweb/zstd-wasm';
    const load=()=>require('brotli-wasm');
    const node=()=>require('@bokuweb/zstd-wasm');
    export default {async fetch(){
      const data=new TextEncoder().encode('こんにちは'.repeat(600));
      const decode=data=>new TextDecoder().decode(data);
      const brotli=await ready;
      const other=await load();
      await zstd.init();
      const common=node();await common.init();
      if(decode(other.decompress(brotli.compress(data)))!==decode(data))throw new Error('brotli');
      if(decode(zstd.decompress(common.compress(data)))!==decode(data))throw new Error('zstd');
      return new Response('ok');
    }}`,
    3,
    true,
  );
});
test('an imported Wasm file is still readable from the bundle and unrelated bytes are rejected', async (t) => {
  const { code, modules } = await run(
    t,
    `
    import {initWasm,inline} from '@css-inline/css-inline-wasm';
    import {readFile} from 'node:fs/promises';
    export default {async fetch(){
      const path=new URL(import.meta.resolve('@css-inline/css-inline-wasm/index_bg.wasm'));
      if(path.protocol!=='file:'||!path.pathname.startsWith('/bundle/'))throw new Error('wrong URL');
      const bytes=await readFile(path);
      if(bytes.readUInt32LE(0)!==0x6d736100)throw new Error('bad header');
      const changed=Buffer.from(bytes);changed[changed.length-1]^=1;
      let rejected=false;
      try{await initWasm(changed)}catch{rejected=true}
      if(!rejected)throw new Error('unrelated binary accepted');
      await initWasm(bytes);
      const out=inline('<html><head><style>p { color: red; }</style></head><body><p>hello</p></body></html>');
      if(!out.includes('style="color: red'))throw new Error(out);
      return new Response('ok');
    }}`,
    1,
  );
  const legacy = await request(code, ['nodejs_compat'], '2025-10-01', modules);
  assert.deepEqual(legacy, { status: 200, body: 'ok' });
});
test('the SQLite callback table supports JS functions and propagates their results', async (t) => {
  await run(
    t,
    `
    import init from '@sqlite.org/sqlite-wasm';
    export default {async fetch(){
      const sqlite=await init(); const db=new sqlite.oo1.DB(':memory:');
      try{
        db.createFunction('increment',(_,n)=>n+1);
        if(db.selectValue('SELECT increment(41)')!==42)throw new Error('callback');
        return new Response('ok');
      }finally{db.close()}
    }}`,
    2,
  );
});
test('wa-sqlite uses the linked module on both registries and respects locateFile', async (t) => {
  const { code, modules } = await run(
    t,
    `
    import init from 'wa-sqlite/dist/wa-sqlite.mjs';
    import {Factory} from 'wa-sqlite';
    import {readFileSync} from 'node:fs';
    import assert from 'node:assert/strict';
    export default {async fetch(){
      const wasmBinary = readFileSync(new URL(import.meta.resolve('wa-sqlite/dist/wa-sqlite.wasm')));
      const located = [];
      for (const options of [{}, {wasmBinary}, {wasmBinary, locateFile(file) {
        located.push(file);
        return file;
      }}]) {
        const db = Factory(await init(options));
        const connection = await db.open_v2(':memory:');
        try {
          const rows = [];
          await db.exec(connection, 'SELECT 6 * 7', row => { rows.push(row[0]); });
          assert.deepEqual(rows, [42]);
        } finally {
          await db.close(connection);
        }
      }
      assert.deepEqual(located, ['wa-sqlite.wasm']);
      return new Response('ok');
    }}`,
    1,
  );
  const legacy = await request(code, [], '2026-08-04', modules);
  assert.deepEqual(legacy, { status: 200, body: 'ok' });
});
test('GEOS can measure distances without a Node loader or import.meta.url', async (t) => {
  const { code, modules } = await run(
    t,
    `
    import init from 'geos-wasm';
    export default {async fetch(){
      const api = await init();
      const from = api.GEOSGeom_createPointFromXY(0, 0);
      const to = api.GEOSGeom_createPointFromXY(3, 4);
      const distance = api.Module._malloc(8);
      try {
        if (!api.GEOSDistance(from, to, distance) || api.Module.getValue(distance, 'double') !== 5)
          throw new Error('wrong distance');
        return new Response('ok');
      } finally {
        api.GEOSGeom_destroy(from);
        api.GEOSGeom_destroy(to);
        api.Module._free(distance);
      }
    }}`,
    3,
  );
  const legacy = await request(code, [], '2026-08-04', modules);
  assert.deepEqual(legacy, { status: 200, body: 'ok' });
});
test('embedded Graphviz and Oniguruma modules are linked at build time', async (t) => {
  await run(
    t,
    `
    import {instance} from '@viz-js/viz';
    import {createOnigurumaEngine} from '@shikijs/engine-oniguruma';
    import load from '@shikijs/engine-oniguruma/wasm-inlined';
    export default {async fetch(){
      const graph=await instance();
      const svg=graph.renderString('digraph{ X -> Y }',{format:'svg'});
      const engine=await createOnigurumaEngine(load);
      const scan=engine.createScanner(['<svg']);
      try{
        const match=scan.findNextMatchSync(svg,0);
        if(!match||match.captureIndices[0].start!==svg.indexOf('<svg'))throw new Error('match');
        return new Response('ok');
      }finally{scan.dispose?.()}
    }}`,
    2,
    true,
  );
});
