import assert from 'node:assert/strict';
import test from 'node:test';

import { build, checkWorker } from './worker-build.mjs';
import { requests } from './workerd.mjs';

test('two requests can independently lock and monitor the same /tmp path', async (t) => {
  const { code, modules } = await build(
    t,
    `
    import assert from 'node:assert/strict';
    import fs from 'node:fs';
    import {watch} from 'chokidar';
    import lock from 'proper-lockfile';
    export default {async fetch(req) {
      const id=new URL(req.url).pathname.slice(1);
      const folder='/tmp/shared';
      const file='/tmp/acquire';
      fs.mkdirSync(folder);
      fs.writeFileSync(file,'abc');
      const release=await lock(file);
      const watcher=watch(folder,{ignoreInitial:true});
      try {
        await new Promise((ok,err)=>watcher.once('ready',ok).once('error',err));
        await assert.rejects(lock(file),e=>e.code==='ELOCKED');
        const add=new Promise((ok,err)=>{
          const timeout=setTimeout(()=>err(new Error('missing file event for '+id)),2000);
          watcher.once('add',name=>{clearTimeout(timeout);ok(name)}).once('error',err);
        });
        await new Promise(ok=>setTimeout(ok,id==='0'?110:240));
        fs.writeFileSync(folder+'/'+id,id);
        assert.equal(await add,folder+'/'+id);
        assert.ok(await lock.check(file));
      } finally {
        await watcher.close();
        await release();
      }
      assert.equal(await lock.check(file),false);
      return new Response(id);
    }};
  `,
  );
  assert.deepEqual(await requests(code, [], '2026-12-17', modules, 2, true), [
    { status: 200, body: '0' },
    { status: 200, body: '1' },
  ]);
});

test('unwatchTree only stops watchFile listeners in the current request', async (t) => {
  const { code, modules } = await build(
    t,
    `
    import assert from 'node:assert/strict';
    import fs from 'node:fs';
    import watch from 'watch';
    let ready=0, stopped=false;
    const delay=ms=>new Promise(ok=>setTimeout(ok,ms));
    async function until(condition){
      for(let i=0;i<200;i++){
        if(condition())return;
        await delay(10);
      }
      throw new Error('timed out waiting for request-local file event');
    }
    export default {async fetch(req){
      const first=new URL(req.url).pathname==='/0';
      const dir='/tmp/tree',file=dir+'/file';
      fs.mkdirSync(dir);
      fs.writeFileSync(file,'before');
      const events=[];
      await new Promise(ok=>watch.watchTree(dir,{interval:0.02},name=>{
        if(typeof name==='object')ok();
        else events.push(name);
      }));
      ready++;
      await until(()=>ready===2);
      if(first){
        watch.unwatchTree(dir);
        stopped=true;
      }else{
        await until(()=>stopped);
        fs.writeFileSync(file,'after');
        await until(()=>events.length>0);
        watch.unwatchTree(dir);
      }
      fs.writeFileSync(file,'ignored');
      await delay(120);
      assert.deepEqual(events,first?[]:[file]);
      return new Response('ok');
    }};
  `,
  );
  for (const result of await requests(code, [], '2026-12-17', modules, 2, true)) {
    assert.deepEqual(result, { status: 200, body: 'ok' });
  }
});

test('proper-lockfile sync operations use a new timestamp after a previous lock', (t) =>
  checkWorker(
    t,
    "import fs from 'node:fs';import lock from 'proper-lockfile';",
    `
    const path='/tmp/resource';
    fs.writeFileSync(path,'text');
    for(let i=0;i<2;i++){
      const release=lock.lockSync(path);
      assert.ok(fs.statSync(path+'.lock').isDirectory());
      assert.equal(lock.checkSync(path),true);
      assert.throws(()=>lock.lockSync(path),e=>e.code==='ELOCKED');
      release();
      assert.equal(lock.checkSync(path),false);
      assert.throws(()=>release(),e=>e.code==='ERELEASED');
    }
  `,
  ));

test('Parcel reports same-size changes, ignores and snapshots, and stops cleanly', (t) =>
  checkWorker(
    t,
    "import fs from 'node:fs';import watcher from '@parcel/watcher';",
    `
    const dir='/tmp/parcel',file=dir+'/x.txt',snapshot='/tmp/snapshot';
    fs.mkdirSync(dir);
    fs.writeFileSync(file,'abc');
    const options={ignore:['*.log']};
    await watcher.writeSnapshot(dir,snapshot,options);
    const records=[];
    const subscription=await watcher.subscribe(dir,(error,events)=>{
      assert.equal(error,null);
      records.push(...events);
    },options);
    fs.writeFileSync(file,'def');
    fs.writeFileSync(dir+'/debug.log','ignore');
    await new Promise(ok=>setTimeout(ok,220));
    await subscription.unsubscribe();
    assert.deepEqual(records,[{type:'update',path:file}]);
    assert.deepEqual(await watcher.getEventsSince(dir,snapshot,options),records);
    fs.unlinkSync(file);
    await new Promise(ok=>setTimeout(ok,150));
    assert.equal(records.length,1);
    assert.deepEqual(await watcher.getEventsSince(dir,snapshot,options),[{type:'delete',path:file}]);
  `,
  ));

test('NSFW excludes paths, pauses and resumes directory notifications', (t) =>
  checkWorker(
    t,
    "import fs from 'node:fs';import nsfw from 'nsfw';",
    `
    const dir='/tmp/nsfw';
    fs.mkdirSync(dir);
    const events=[];
    const watcher=await nsfw(dir,changes=>events.push(...changes),{debounceMS:50,excludedPatterns:['*.tmp']});
    await watcher.start();
    fs.writeFileSync(dir+'/first','test');
    fs.writeFileSync(dir+'/debug.tmp','ignore');
    await new Promise(ok=>setTimeout(ok,160));
    await watcher.pause();
    fs.writeFileSync(dir+'/paused','test');
    await watcher.resume();
    fs.writeFileSync(dir+'/first','data');
    await new Promise(ok=>setTimeout(ok,150));
    await watcher.stop();
    assert.deepEqual(events.map(e=>[e.file,e.action]),[['first',nsfw.ActionType.CREATED],['first',nsfw.ActionType.MODIFIED]]);
  `,
  ));

test('tail delivers appended lines without changing the global filesystem', (t) =>
  checkWorker(
    t,
    "import {Tail} from 'tail';import fs from 'node:fs';",
    `
    const file='/tmp/tail.log';
    fs.writeFileSync(file,'before\\n');
    const stream=new Tail(file);
    const lines=[];
    stream.on('line',text=>lines.push(text));
    fs.appendFileSync(file,'after\\n');
    await new Promise(ok=>setTimeout(ok,260));
    stream.unwatch();
    assert.deepEqual(lines,['after']);
    assert.throws(()=>fs.watch(file),e=>e.code==='ERR_UNSUPPORTED_OPERATION');
  `,
  ));
