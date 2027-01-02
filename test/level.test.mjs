import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import test from 'node:test';

import { createResolver } from 'phinbel/core';

import { build, checkDeferredWorker, checkWorker } from './worker-build.mjs';
import { requests } from './workerd.mjs';

test('Level orders binary keys, supports snapshots and reopens within a request only', async (t) => {
  await checkWorker(
    t,
    `
    import fs from 'node:fs';
    import {Level} from 'level';
    import {ClassicLevel} from 'classic-level';
  `,
    `
    const path='/tmp/store';
    const db=new Level(path,{errorIfExists:true});
    await db.open();
    const conflict=new ClassicLevel(path);
    await assert.rejects(conflict.open(),e=>e.cause?.code === 'LEVEL_LOCKED');
    await db.batch([{type:'put',key:'b',value:'old'}, {type:'put',key:'a',value:'first'}]);
    const snapshot=db.snapshot();
    await db.put("b","new");
    assert.equal(db.getSync("b"),"new");
    assert.equal(await db.get("b",{snapshot}),"old");
    await snapshot.close();
    assert.deepEqual(await db.keys().all(),["a","b"]);
    assert.equal(await db.approximateSize("a","b"),6);
    const key=Buffer.from([255,0,127]);
    const bytes={keyEncoding:"buffer",valueEncoding:"buffer"};
    await db.put(key,Buffer.from([254,0,255]),bytes);
    await db.close();
    const next=new ClassicLevel(path,{createIfMissing:false});
    assert.equal(await next.get("b"),"new");
    assert.deepEqual(await next.get(key,bytes),Buffer.from([254,0,255]));
    await next.del("a");
    await next.close();
    await db.open({errorIfExists:false});
    assert.equal(await db.get('a'),undefined);
    await db.close();
    await ClassicLevel.destroy(path);
    assert.equal(fs.existsSync(path),false);
    fs.mkdirSync(path);
    fs.writeFileSync(path+'/CURRENT','keep');
    await assert.rejects(new Level(path).open());
    await assert.rejects(ClassicLevel.destroy(path));
    assert.equal(fs.readFileSync(path+'/CURRENT','utf8'),'keep');
  `,
  );
});

test('LevelDOWN keeps callback, binary range and delete semantics', async (t) => {
  await checkWorker(
    t,
    `import leveldown from 'leveldown';`,
    `
    const path='/tmp/down';
    const db=leveldown(path);
    const call=(obj,fn,...args)=>new Promise((ok,fail)=>obj[fn](...args,(e,v)=>e?fail(e):ok(v)));
    await call(db,'open');
    const key=Buffer.from([255,254]);
    const data=Buffer.from([0,254,252]);
    await call(db,'put',key,data);
    await call(db,'put','a','hello');
    await call(db,'close');
    const second=new leveldown(path);
    await call(second,'open',{createIfMissing:false});
    assert.deepEqual(await call(second,'get',key),data);
    const iter=second.iterator({gte:Buffer.from([255])});
    assert.deepEqual(await call(iter,'next'),key);
    await call(iter,'end');
    await call(second,'del',key);
    await assert.rejects(call(second,'get',key),/NotFound/);
    await call(second,'close');
    await call(leveldown,'destroy',path);
  `,
  );
});

for (const pkg of ['pouchdb', 'pouchdb-node']) {
  test(pkg + ' isolates document versions and deletion between concurrent requests', async (t) => {
    const { code, modules } = await build(
      t,
      `
      import assert from 'node:assert/strict';
      import PouchDB from '${pkg}';
      export default {async fetch(req){
        const id=new URL(req.url).pathname.slice(1);
        const path='/tmp/db';
        const db=new PouchDB(path);
        await db.put({_id:"one",id});
        await assert.rejects(db.put({_id:"one",id:'conflict'}),e=>e.status===409);
        await new Promise(ok=>setTimeout(ok,id==='0'?40:120));
        assert.equal((await db.get("one")).id,id);
        await db.close();
        const next=new PouchDB(path);
        assert.equal((await next.get("one")).id,id);
        await next.destroy();
        const empty=new PouchDB(path);
        await assert.rejects(empty.get("one"),e=>e.status===404);
        await empty.destroy();
        return new Response(id);
      }};
    `,
    );
    assert.deepEqual(await requests(code, [], '2026-12-17', modules, 2, true), [
      { status: 200, body: '0' },
      { status: 200, body: '1' },
    ]);
  });
}

test('both ordered-binary entries decode original LMDB keys without runtime code generation', async (t) => {
  const require = createRequire(import.meta.url);
  const lmdb = createRequire(require.resolve('lmdb'));
  const common = lmdb.resolve('ordered-binary');
  const esm = join(dirname(common), '../index.js');
  const resolver = createResolver();
  for (const file of [common, esm]) {
    const source = await readFile(file, 'utf8');
    const result = resolver.transform(file, source);
    assert.doesNotMatch(result, /makeStringBuilder|new Function\(/);
    assert.equal(resolver.transform(file, result), undefined);
    assert.equal(
      resolver.transform(file, 'const readString = eval(makeStringBuilder());'),
      undefined,
    );
    assert.equal(createResolver({ mode: 'audit' }).transform(file, source), undefined);
    assert.equal(
      createResolver({ exclude: ['ordered-binary'] }).transform(file, source),
      undefined,
    );
  }
  const original = lmdb('ordered-binary');
  const keys = [
    '',
    'plain',
    '\u0000\u0001\u0002\u0003\u0004A',
    'ñÅ',
    '東京🍵大阪',
    'x'.repeat(47) + '🍵日本語',
    '🌙'.repeat(60),
    ['区切り', '\u0000item', 23, 'abc'],
  ];
  const pairs = keys.map((key) => [key, original.toBufferKey(key).toString('hex')]);
  await checkDeferredWorker(
    t,
    `
    import assert from 'node:assert/strict';
    import * as ordered from ${JSON.stringify(esm)};
    import { open } from 'lmdb';
    const common = require(${JSON.stringify(common)});
    export default { async fetch() {
      const db = open({path:'/tmp/ordered',encoding:'ordered-binary'});
      try {
        for (const [key, hex] of ${JSON.stringify(pairs)}) {
          const bytes = Buffer.from(hex,'hex');
          for (const codec of [ordered, common]) {
            assert.deepEqual(codec.fromBufferKey(bytes), key);
            // readKey caches a DataView on numeric keys. Compare the encoded bytes.
            assert.equal(Buffer.from(codec.toBufferKey(key)).toString('hex'), hex);
            assert.equal(bytes.toString('hex'), hex);
            const frame = Buffer.concat([Buffer.from([99]),bytes,Buffer.from([111])]);
            assert.deepEqual(codec.readKey(frame,1,1+bytes.length), key);
            assert.equal(frame.at(-1),111);
          }
          await db.put(key,key);
          assert.deepEqual(db.get(key),key);
        }
      } finally { await db.close(); }
      return new Response('ok');
    }};
    `,
  );
});

test('lmdb isolates pending writes, aborts and preserves ordered, versioned keys on reopen', async (t) => {
  await checkWorker(
    t,
    `import {open,ABORT} from 'lmdb';`,
    `
    const path='/tmp/txn';
    const db=open({path,useVersions:true});
    assert.equal(await db.put(3,{n:3},1),true);
    assert.equal(await db.put(3,{n:8},2,9),false);
    assert.equal(db.getEntry(3).version,1);
    const child=db.openDB('other',{encoding:'binary',useVersions:false});
    const bytes=Buffer.from([254,0,10]);
    await child.put('a',bytes);
    bytes.fill(0);
    db.transactionSync(()=>{db.putSync(1,'hi');child.removeSync('a');return ABORT;});
    assert.deepEqual(child.get('a'),Buffer.from([254,0,10]));
    assert.equal(db.get(1),undefined);
    let resume;
    const pending=db.transaction(async()=>{
      db.putSync(2,{n:2},1);
      await new Promise(ok=>{resume=ok});
      assert.equal(db.get(2).n,2);
      await db.put(4,{n:4},1);
    });
    assert.equal(db.get(2),undefined);
    resume();
    await pending;
    await assert.rejects(db.transaction(async()=>{await db.remove(4); throw Error('undo')}),/undo/);
    assert.deepEqual([...db.getKeys({start:4,end:2,reverse:true})],[4,3]);
    assert.deepEqual(await db.getMany([3,4]),[{n:3},{n:4}]);
    await child.close();
    await db.close();
    const copy=open(path,{readOnly:true,useVersions:true});
    assert.deepEqual(copy.get(3),{n:3});
    await assert.rejects(copy.put('x','denied'),/read-only/);
    await copy.close();
    assert.throws(()=>open({path,encryptionKey:'unsupported'}),/Unsupported/);
  `,
  );
});

test('node-lmdb preserves typed values and active readers across commit and rollback', async (t) => {
  await checkWorker(
    t,
    `import lmdb from 'node-lmdb';`,
    `
    const env=new lmdb.Env();
    env.open({path:'/tmp/env',maxDbs:2});
    const db=env.openDbi({name:'named',create:true});
    const t=env.beginTxn();
    t.putString(db,'k','日本語');
    t.putNumber(db,'n',-12.25);
    t.putBinary(db,'b',Buffer.from([255,0,4]));
    t.putBoolean(db,'yes',true);
    t.commit();
    const reader=env.beginTxn({readOnly:true});
    const w=env.beginTxn();
    w.putString(db,'k','new');
    w.del(db,'n');
    assert.throws(()=>w.putString(db,'k','bad',{noOverwrite:true}),/KEYEXIST/);
    w.commit();
    assert.equal(reader.getString(db,'k'),'日本語');
    assert.throws(()=>reader.del(db,'k'),/Read-only/);
    assert.equal(reader.getNumber(db,'n'),-12.25);
    reader.abort();
    const abort=env.beginTxn();
    abort.del(db,'k');
    abort.abort();
    const current=env.beginTxn({readOnly:true});
    assert.equal(current.getString(db,'k'),'new');
    assert.equal(current.getNumber(db,'n'),null);
    assert.equal(current.getBoolean(db,'yes'),true);
    assert.deepEqual(current.getBinary(db,'b'),Buffer.from([255,0,4]));
    current.abort();
    db.close();
    env.close();
  `,
  );
});
