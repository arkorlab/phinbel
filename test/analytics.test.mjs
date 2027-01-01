import test from 'node:test';

import { checkWorker } from './worker-build.mjs';

test('PGlite initializes an isolated database with text search and PL/pgSQL', (t) =>
  checkWorker(
    t,
    `import {PGlite} from '@electric-sql/pglite';`,
    `const db=new PGlite();
 try{
   await db.exec('create table scores(id int primary key, score int not null);');
   await db.query('insert into scores values ($1,$2)',[1,25]);
   await assert.rejects(db.transaction(async tx=>{
     await tx.query('update scores set score=42');
     throw new Error('abort');
   }),/abort/);
   const {rows}=await db.query("select score, to_tsvector('english','running') as words from scores");
   assert.equal(rows[0].score,25);
   assert.match(rows[0].words,/'run':1/);
   await db.exec('do $$ begin update scores set score = score + 1; end $$;');
   assert.equal((await db.query('select score from scores')).rows[0].score,26);
   // Only the PostgreSQL linear memory. JS, initdb and MEMFS are additional.
   assert.ok(db.Module.HEAPU8.byteLength<64*1024*1024);
 }finally{await db.close();}`,
    /module-.*\.wasm$/,
  ));

test('DuckDB links an independent in-memory runtime per instance', (t) =>
  checkWorker(
    t,
    `import * as duck from '@duckdb/duckdb-wasm/dist/duckdb-node-blocking.cjs';`,
    `const bundle={mainModule:'duckdb-eh.wasm',mainWorker:''};
 const runtime=globalThis.DUCKDB_RUNTIME;
 async function instance(){
   const db=await duck.createDuckDB({eh:bundle,mvp:bundle},new duck.VoidLogger(),duck.NODE_RUNTIME);
   await db.instantiate();
   return db;
 }
 const a=await instance();
 const c=a.connect();
 try{
   assert.equal(c.query("select version() as v").get(0).v,a.getVersion());
   c.query('create table numbers as select * from range(3)');
   assert.equal(Number(c.query('select sum(range)::bigint as s from numbers').get(0).s),3);
   assert.equal(globalThis.DUCKDB_RUNTIME,runtime);
 }finally{c.close();a.reset();}`,
    /duckdb-eh.*\.wasm$/,
  ));

test('DuckDB Node API reads Arrow chunks, binds parameters and checks connection lifetimes', (t) =>
  checkWorker(
    t,
    `import {DuckDBInstance} from '@duckdb/node-api';
 import binding from '@duckdb/node-bindings';`,
    `const db=await DuckDBInstance.create(':memory:',{threads:1});
 const c=await db.connect();
 try{
   const version=await c.runAndReadAll('select version() as v');
   assert.equal(version.getRows()[0][0],binding.library_version());
   await c.run('create table items(id integer, label varchar)');
   const insert=await c.run('insert into items values (1,?),(2,NULL)',["it\\'s text"]);
   assert.equal(Number(insert.rowsChanged),2);
   const rows=await c.runAndReadAll('select id, label, id=1 as present from items order by id');
   assert.deepEqual(rows.columnNames(),['id','label','present']);
   assert.deepEqual(rows.getRows(),[[1,"it's text",true],[2,null,false]]);
   assert.deepEqual(rows.getRowObjects()[1],{id:2,label:null,present:false});
   assert.equal(rows.columnType(0).toString(),'INTEGER');
   const many=await c.runAndReadAll('select i::bigint as number from range(2130) t(i) order by i');
   assert.equal(many.getRows()[2129][0],2129n);
   await assert.rejects(c.run('select * from no_such_table'));
   await assert.rejects(c.run('select ?', [{bad:true}]));
 }finally{c.closeSync();db.closeSync();}
 await assert.rejects(c.run('select 1'));
 await assert.rejects(db.connect());
 await assert.rejects(DuckDBInstance.create('/tmp/db'));`,
    /duckdb-eh.*\.wasm$/,
  ));

test('nodejs-polars eager frames validate shapes, keep nulls and aggregate primitive columns', (t) =>
  checkWorker(
    t,
    `import pl from 'nodejs-polars';`,
    `const df=pl.DataFrame({id:new Int32Array([1,2,3]),n:[4,null,8],tag:['x','y','z']});
 assert.deepEqual(df.shape,{height:3,width:3});
 assert.deepEqual(df.columns,['id','n','tag']);
 const s=df.getColumn('n');
 assert.equal(s.sum(),12);
 assert.equal(s.mean(),6);
 assert.equal(s.min(),4);
 assert.equal(s.max(),8);
 assert.equal(s.nullCount(),1);
 assert.equal(s.get(-1),8);
 assert.equal(df.schema.id.variant,'Int32');
 assert.deepEqual(df.row(1),[2,null,'y']);
 assert.deepEqual(df.head(1).toRecords(),[{id:1,n:4,tag:'x'}]);
 assert.deepEqual(df.dropNulls().toObject(),{id:[1,3],n:[4,8],tag:['x','z']});
 assert.deepEqual(s.sort({descending:true,nullsLast:true}).toArray(),[8,4,null]);
 assert.deepEqual(s.toArray(),[4,null,8]);
 assert.deepEqual(s.filter([false,true,true]).toArray(),[null,8]);
 assert.equal(pl.DataFrame([{a:7},{a:8}]).getColumn('a').sum(),15);
 assert.throws(()=>df.getColumn('missing'));
 assert.throws(()=>pl.DataFrame({a:[1,2],b:[3]}));
 assert.throws(()=>df.getColumn('tag').sum());`,
  ));

test('nodejs-polars matches 0.26.2 Series boolean reduction and null ordering', (t) =>
  checkWorker(
    t,
    "import pl from 'nodejs-polars';",
    `
    for(const [values,expected] of [
      [[],false], [[false,null],false], [[true,null,false],true],
      [[true,false,true],false], [[true,true,null,true],false]
    ]) assert.equal(pl.Series('flags',values,pl.Bool).sum(),expected);
    assert.equal(pl.Series([true,null,false,true]).mean(),2/3);
    const s=pl.Series([3,null,1,null,2]);
    assert.deepEqual(s.sort().toArray(),[null,null,1,2,3]);
    assert.deepEqual(s.sort({nullsLast:true}).toArray(),[1,2,3,null,null]);
    assert.deepEqual(s.sort({descending:true}).toArray(),[null,null,3,2,1]);
    assert.deepEqual(s.sort({descending:true,nullsLast:true}).toArray(),[3,2,1,null,null]);
    const floats=pl.Series([NaN,1,null,NaN,2]);
    assert.deepEqual(floats.sort().toArray(),[null,1,2,NaN,NaN]);
    assert.deepEqual(floats.sort({descending:true,nullsLast:true}).toArray(),[NaN,NaN,2,1,null]);
  `,
  ));
