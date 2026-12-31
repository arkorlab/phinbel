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
