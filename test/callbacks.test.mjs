import assert from 'node:assert/strict';
import test from 'node:test';

import { build, checkWorker } from './worker-build.mjs';
import { request } from './workerd.mjs';

test('the CLI awaits pending direct callback wrappers only inside async functions', (t) =>
  checkWorker(
    t,
    "import wrap from 'deasync';",
    `let turn=0;queueMicrotask(()=>turn++);
 const sync=wrap((n,done)=>done(null,n+1));
 assert.equal(sync(3),4);
 assert.equal(turn,0);
 const twice=wrap((n,done)=>setTimeout(()=>done(null,2*n),1));
 const previous=42
 twice(5)
 wrap.sleep(1)
 assert.equal(previous,42)
 if(false) twice(2);
 assert.equal(twice(twice(7)),28);
 assert.equal(turn,1);
 const plusOne=async n=>twice(n)+1;
 assert.equal(await plusOne(5),11);
 const sleep=async n=>wrap.sleep(n);
 await sleep(1);
 let passed=false;
 try { wrap(cb=>queueMicrotask(()=>cb(new Error("reason"))))(); }
 catch(error) {passed=error.message==="reason";}
 assert.ok(passed);
 const original=wrap(cb=>setTimeout(()=>cb(null,1),1));
 const escape=fn=>fn;
 assert.throws(escape(original),{code:'ENOTSUP'});
 function syncOnly(){ return wrap(cb=>setTimeout(cb,1))(); }
 assert.throws(syncOnly,{code:'ENOTSUP'});
 const shadow=async wrap=>wrap(fn=>fn())();
 assert.equal(await shadow(()=>()=>42),42);`,
  ));

test('a verified CommonJS binding can suspend a plain Worker without a Node event loop', async (t) => {
  const { code, findings, modules } = await build(
    t,
    `const complete=require('deasync');
 const fromLater=complete((resolve,cb)=>resolve.then(v=>cb(null,v)));
 export default {async fetch(){
   const result=fromLater(Promise.resolve("waited"));
   return new Response(result+"!");
 }};`,
    false,
  );
  assert.ok(findings.some((f) => f.source === 'deasync' && f.reason.includes('async entry')));
  assert.deepEqual(await request(code, [], '2025-10-01', modules), {
    status: 200,
    body: 'waited!',
  });
});

test('mixed synchronous and asynchronous callers keep the synchronous API', async (t) => {
  const { findings } = await build(
    t,
    `import deasync from 'deasync';
 const operation=deasync(cb=>cb(null,3));
 const read=()=>operation();
 export default {async fetch(){return new Response(String(read()+operation()))}};`,
  );
  assert.ok(!findings.some((f) => f.reason.includes('async entry')));
});
