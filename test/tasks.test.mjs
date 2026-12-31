import assert from 'node:assert/strict';
import test from 'node:test';

import { build, checkWorker } from './worker-build.mjs';
import { requests } from './workerd.mjs';

test('function pools clone parameters, limit concurrent work and report errors', async (t) => {
  await checkWorker(
    t,
    `
    import workerpool from 'workerpool';
    import {StaticPool,DynamicPool} from 'node-worker-threads-pool';
    import AsyncWorker from 'async-worker';
    import Parallel from 'paralleljs';
  `,
    `
    const pool=workerpool.pool({maxWorkers:1,maxQueueSize:1});
    let resume;
    const first=pool.exec(obj=>new Promise(done=>{
      resume=()=>{obj.value++;done(obj);};
    }),[{value:5}]);
    const input={value:2};
    const second=pool.exec(v=>v.value++,[input]);
    input.value=8;
    assert.equal(pool.stats().pendingTasks,1);
    await assert.rejects(pool.exec(()=>0),/queue is full/);
    resume();
    assert.deepEqual(await first,{value:6});
    assert.equal(await second,2);
    assert.equal(input.value,8);
    await assert.rejects(pool.exec(()=>{throw new Error('job failed');}),/job failed/);
    await pool.terminate();
    await assert.rejects(pool.exec(()=>0),/closed/);
    const stat=new StaticPool({size:2,task:function(n){return n*this.workerData;},workerData:4});
    assert.equal(await stat.exec(3),12);
    await stat.destroy();
    const dyn=new DynamicPool(1);
    assert.equal(await dyn.exec({task:n=>n**3,param:4}),64);
    await dyn.destroy();
    const Worker=AsyncWorker.default??AsyncWorker;
    const w=new Worker();
    assert.equal(await w.task((x,y)=>x-y,22,3),19);
    await w.kill();
    assert.deepEqual(await new Parallel([2,4,8]).map(n=>n*2),[4,8,16]);
  `,
  );
});

test('file pools link TypeScript and ESM and discard queued aborted work', async (t) => {
  await checkWorker(
    t,
    `
    import {Piscina as Pool} from 'piscina';
    import Tinypool from 'tinypool';
    import {FixedThreadPool} from 'poolifier';
  `,
    `
    const p=new Pool({filename:new URL('./call.ts',import.meta.url).href,maxThreads:1,workerData:6});
    const signal=new AbortController();
    const first=p.run(5);
    const skipped=p.run(8,{signal:signal.signal});
    signal.abort(new Error('skipped'));
    await assert.rejects(skipped,/skipped/);
    assert.equal(await first,30);
    assert.equal(await p.run(1,{name:'count'}),1);
    await assert.rejects(p.run(0,{name:'other'}),/does not export/);
    await p.close();
    const q=new Tinypool({filename:new URL('./task.mjs',import.meta.url)});
    assert.equal(await q.run({n:3}),'value 3');
    await q.destroy();
    const r=new FixedThreadPool(2,'./group.cjs');
    assert.deepEqual(await r.mapExecute([1,4,7]),[6,9,12]);
    await r.destroy();
  `,
    undefined,
    {
      'call.ts': `import {workerData} from 'node:worker_threads';
      let calls=0;
      export function count(){return calls}
      export default async function run(input:number){calls++;return input*workerData;}
    `,
      'task.mjs': 'export default value=>"value "+value.n',
      'group.cjs':
        'const {ThreadWorker}=require("poolifier");module.exports=new ThreadWorker(x=>x+5)',
    },
  );
});

test('linked jobs resolve without import.meta.url and leave unrelated URLs alone', async (t) => {
  const { code } = await build(
    t,
    `
    import Piscina from 'piscina';
    import {fileURLToPath} from 'node:url';
    import assert from 'node:assert/strict';
    const job = new URL('./job.mjs', import.meta.url);
    export default {async fetch(){
      assert.equal(import.meta.url, undefined);
      assert.throws(()=>new URL('./unrelated.mjs', import.meta.url));
      assert.equal(job.href,'file:///bundle/job.mjs');
      const pools = [
        new Piscina({filename: job}),
        new Piscina({filename: job.href}),
        new Piscina({filename: fileURLToPath(new URL('./job.mjs',import.meta.url))}),
        new Piscina({filename: './plain.cjs'}),
      ];
      try {
        const results = await Promise.all(pools.map(p=>p.run(7)));
        assert.deepEqual(results, [14,14,14,21]);
        return new Response('ok');
      } finally { await Promise.all(pools.map(p=>p.close())); }
    }};
    `,
    true,
    {
      'job.mjs': 'export default n => n*2',
      'plain.cjs': 'module.exports = n => n*3',
    },
  );
  for (const result of await requests(code, ['nodejs_compat'], '2025-10-01'))
    assert.deepEqual(result, { status: 200, body: 'ok' });
});

test('one bundle gives concurrent requests distinct job module state', async (t) => {
  const { code, findings } = await build(
    t,
    `
    import {Worker} from 'jest-worker';
    import {fileURLToPath} from 'node:url';
    export default {async fetch(req){
      const path=fileURLToPath(new URL('./job.cjs',import.meta.url));
      const instance=new Worker(path,{setupArgs:[new URL(req.url).pathname]});
      try{
        const v=await instance.change();
        return new Response(v+" "+await instance.change());
      }finally{await instance.end();}
    }};
  `,
    true,
    {
      'job.cjs': `let value=0,prefix;
      exports.setup=x=>{prefix=x;};
      exports.change=async()=>{await new Promise(r=>setTimeout(r,3));return prefix+':'+ ++value;};
      exports.teardown=()=>{if(value!==2)throw Error('shared module');};
    `,
    },
  );
  assert.ok(findings.some((f) => f.resolved?.endsWith('job.cjs')));
  assert.deepEqual(await requests(code, [], '2026-12-17', {}, 2, true), [
    { status: 200, body: '/0:1 /0:2' },
    { status: 200, body: '/1:1 /1:2' },
  ]);
});

test('callback, message port, exposed API and registered task jobs', async (t) => {
  await checkWorker(
    t,
    `
    import workerFarm from 'worker-farm';
    import bt from 'bthreads';
    import {Worker,spawn,Thread} from 'threads';
    import Pool from 'worker-threads-pool';
    import workerpool from 'workerpool';
    import {once} from 'node:events';
  `,
    `
    const farm=workerFarm('./callback.cjs');
    const r=await new Promise((ok,fail)=>farm(16,(e,v)=>e?fail(e):ok(v)));
    assert.equal(r,4);
    await new Promise(resolve=>workerFarm.end(farm,resolve));
    const api=await spawn(new Worker('./expose.cjs'));
    assert.equal(await api.sum(7,8),15);
    await Thread.terminate(api);
    const input={n:20};
    const w=new bt.Worker('./port.cjs',{workerData:4});
    const message=once(w,'message');
    w.postMessage(input);
    input.n=9;
    assert.deepEqual(await message,[80]);
    await w.terminate();
    const pool=new Pool({max:1});
    const single=await new Promise((ok,fail)=>pool.acquire('./port.cjs',{workerData:5},(e,w)=>e?fail(e):ok(w)));
    const next=once(single,'message');
    single.postMessage({n:5});
    assert.deepEqual(await next,[25]);
    await single.terminate();
    const wp=workerpool.pool('./raw.cjs');
    assert.deepEqual(await wp.exec('square',[11]),121);
    await wp.terminate();
  `,
    undefined,
    {
      'callback.cjs': 'module.exports=(a,cb)=>cb(null,Math.sqrt(a));',
      'expose.cjs': 'require("threads/worker").expose({sum:(x,y)=>x+y});',
      'port.cjs':
        'const {parentPort,workerData}=require("node:worker_threads");parentPort.on("message",({n})=>parentPort.postMessage(n*workerData));',
      'raw.cjs': 'require("workerpool").worker({square:n=>n*n});',
    },
  );
});

test('stream jobs honor writes, flush and finish on request-local streams', async (t) => {
  await checkWorker(
    t,
    `
    import ThreadStream from 'thread-stream';
    import {readFileSync} from 'node:fs';
    import {once} from 'node:events';
  `,
    `
    const s=new ThreadStream({filename:new URL('./dest.cjs',import.meta.url),workerData:'/tmp/output'});
    await once(s,'ready');
    s.write('data');
    await new Promise((res,rej)=>s.flush(e=>e?rej(e):res()));
    assert.equal(readFileSync('/tmp/output','utf8'),'data');
    const close=once(s,'close');
    s.end('!');
    await close;
    assert.equal(readFileSync('/tmp/output','utf8'),'data!');
  `,
    undefined,
    { 'dest.cjs': 'module.exports=file=>require("node:fs").createWriteStream(file)' },
  );
});

test('unrelated URLs, dynamic filenames and shadowed bindings never link a job', async (t) => {
  const { code, findings } = await build(
    t,
    `
    import Piscina from 'piscina';
    const path=new URL('./unrelated.cjs',import.meta.url);
    export function shadow(Piscina){return new Piscina({filename:'./shadow.cjs'});}
    export default {async fetch(){
      const p=new Piscina({filename:'./'+path.pathname.split('/').pop()});
      try{await p.run(0);}catch(e){return new Response(e.message);}
      return new Response('unexpected');
    }};
  `,
    true,
    {
      'unrelated.cjs': 'throw new Error("unrelated marker")',
      'shadow.cjs': 'throw new Error("shadow marker")',
    },
  );
  assert.doesNotMatch(code, /unrelated marker|shadow marker/);
  assert.equal(
    findings.some((f) => f.resolved?.endsWith('.cjs') && f.reason.includes('linked job')),
    false,
  );
  for (const result of await requests(code, [], '2026-12-17'))
    assert.match(result.body, /not statically bundled/);
});
