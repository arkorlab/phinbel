import assert from 'node:assert/strict';
import { join } from 'node:path';
import test from 'node:test';

import { build, checkWorker } from './worker-build.mjs';
import { requests } from './workerd.mjs';

test('explicit esbuild registration is private to the operation across awaits and unregisters', async (t) => {
  const { code, modules } = await build(
    t,
    `
    import assert from 'node:assert/strict';
    import fs from 'node:fs';
    import {createRequire} from 'node:module';
    import {register} from 'esbuild-register/dist/node';
    const load=createRequire(import.meta.url);
    export default {async fetch(req){
      const filename='/tmp/entry.ts';
      const active=new URL(req.url).pathname==='/0';
      fs.writeFileSync(filename,'import {value} from "./value";export const name:string=value;');
      fs.writeFileSync('/tmp/value.ts','export const value:string="ok";');
      assert.throws(()=>load(filename));
      const subscription=active&&register({target:'es2020'});
      try {
        await new Promise(r=>setTimeout(r,active?12:4));
        if(active){
          assert.equal(load.resolve(filename),filename);
          assert.equal(load('/tmp/entry').name,'ok');
          assert.equal(load(filename),load(filename));
          assert.equal(load('node:fs').existsSync(filename),true);
        }else{
          assert.throws(()=>load(filename));
          assert.throws(()=>load.resolve(filename));
        }
      }finally{
        if(subscription)subscription.unregister();
      }
      assert.throws(()=>load(filename));
      return new Response('ok');
    }};
  `,
  );
  const res = await requests(code, [], '2026-12-17', modules, 2, true);
  for (const entry of res) assert.deepEqual(entry, { status: 200, body: 'ok' });
});

test('Babel registration applies the supplied transform only to selected files', async (t) => {
  await checkWorker(
    t,
    `
    import fs from 'node:fs';
    import {createRequire} from 'node:module';
    import register,{revert} from '@babel/register';
  `,
    `
    const a='/tmp/a.es6', b='/tmp/b.es6';
    const load=createRequire(import.meta.url);
    const source='module.exports={answer:42};';
    fs.writeFileSync(a,source);
    fs.writeFileSync(b,source);
    assert.throws(()=>load(a));
    register({only:[a],extensions:['.es6'],babelrc:false,configFile:false,cache:false,
      plugins:[()=>({visitor:{NumericLiteral(path){if(path.node.value===42)path.node.value=700;}}})]});
    try{
      assert.equal(load.resolve(a),a);
      assert.equal(load(a).answer,700);
      assert.throws(()=>load(b));
    }finally{revert();}
    assert.throws(()=>load(a));
  `,
    undefined,
    {},
    join(import.meta.dirname, 'fixtures', 'hooks'),
  );
});
