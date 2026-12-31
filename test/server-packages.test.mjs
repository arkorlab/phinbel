import test from 'node:test';

import { checkWorker } from './worker-build.mjs';

test('use installed iconv-lite streams, the shipped DTrace fallback and the scheduler', async (t) => {
  await checkWorker(
    t,
    `
    import parse from 'rtf-parser';
    import bunyan from 'bunyan';
    import later from 'later';
  `,
    `
    let record;
    const log=bunyan.createLogger({name:'test',streams:[{type:'raw',stream:{write(r){record=r;}}}]});
    const doc=await new Promise((ok,fail)=>parse.string("{\\\\rtf1\\\\ansi Table}",(e,v)=>e?fail(e):ok(v)));
    log.info({doc},'parsed');
    assert.equal(record.msg,'parsed');
    assert.match(JSON.stringify(record.doc),/Table/);
    const cron=later.schedule(later.parse.cron('*/15 * * * *'));
    assert.equal(cron.next(1,new Date('2025-01-01T03:19:00Z')).getUTCMinutes(),30);
    assert.equal(globalThis.later,undefined);
  `,
  );
});

test('Swagger UI serves the files from its published installation', async (t) => {
  await checkWorker(
    t,
    `
    import express from 'express';
    import ui from 'swagger-ui-express';
    import dist from 'swagger-ui-dist';
    import supertest from 'supertest';
    import {readFileSync} from 'node:fs';
  `,
    `
    const path=dist.getAbsoluteFSPath();
    assert.match(readFileSync(path+'/index.html','utf8'),/swagger-ui/);
    const app=express();
    app.use('/docs',ui.serve,ui.setup({openapi:'3.0.0',info:{title:'test',version:'1'},paths:{}}));
    const request=supertest(app);
    await request.get('/docs/').expect(200).expect(/swagger-ui/);
    const css=await request.get('/docs/swagger-ui.css').expect(200);
    assert.equal(css.text,readFileSync(path+'/swagger-ui.css','utf8'));
    await request.get('/docs/swagger-ui-init.js').expect(200).expect(/openapi/);
  `,
  );
});

test('TypeORM builds parameterized Postgres queries using its installed driver', async (t) => {
  await checkWorker(
    t,
    `
    import 'reflect-metadata';
    import {DataSource} from 'typeorm';
  `,
    `
    const db=new DataSource({type:'postgres'});
    const [query,params]=db.createQueryBuilder().select('b.id').from('books','b')
      .where('b.title = :name',{name:"Maria's House"}).getQueryAndParameters();
    assert.match(query,/SELECT .* FROM "books" "b"/);
    assert.ok(query.includes('$1'));
    assert.deepEqual(params,["Maria's House"]);
  `,
  );
});

test('sqlite3 preserves callback order, bound parameters, errors and transaction rollback', async (t) => {
  await checkWorker(
    t,
    `
    import sqlite3 from 'sqlite3';
    import {promisify} from 'node:util';
  `,
    `
    const db=new sqlite3.Database(':memory:');
    const run=promisify(db.run.bind(db));
    const all=promisify(db.all.bind(db));
    const writes=[];
    db.serialize(()=>{
      db.exec('CREATE TABLE items(id INTEGER PRIMARY KEY, name TEXT NOT NULL)');
      const stmt=db.prepare('INSERT INTO items(name) VALUES(?)');
      for(const name of ['one','two'])stmt.run(name,function(err){
        assert.ifError(err);writes.push([this.lastID,this.changes]);
      });
      stmt.finalize();
    });
    const result=await all('SELECT * FROM items WHERE id>:min ORDER BY id',{':min':0});
    assert.deepEqual(writes,[[1,1],[2,1]]);
    assert.deepEqual(result,[{id:1,name:'one'},{id:2,name:'two'}]);
    await run('BEGIN');
    await run('DELETE FROM items');
    await run('ROLLBACK');
    assert.equal((await all('SELECT * FROM items')).length,2);
    await assert.rejects(run('INSERT INTO items(name) VALUES(?)',null),/NOT NULL/);
    await assert.rejects(all('SELECT * FROM missing'),/no such table/);
    await promisify(db.close.bind(db))();
    assert.equal(db.open,false);
  `,
  );
});

test('a tile written through MBTiles survives closing and reopening in one request', async (t) => {
  await checkWorker(
    t,
    `
    import MBTiles from '@mapbox/mbtiles';
    import {promisify} from 'node:util';
  `,
    `
    const open=mode=>new Promise((res,rej)=>new MBTiles('/tmp/test.mbtiles?mode='+mode,(e,v)=>e?rej(e):res(v)));
    const call=(db,key,...args)=>promisify(db[key].bind(db))(...args);
    const db=await open('rwc');
    const image=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aYXYAAAAASUVORK5CYII=','base64');
    await call(db,'startWriting');
    await call(db,'putTile',2,1,2,image);
    await call(db,'stopWriting');
    await call(db,'close');
    const reader=await open('ro');
    assert.deepEqual(await call(reader,'getTile',2,1,2),image);
    await assert.rejects(call(reader,'getTile',2,0,0),/does not exist/);
    await call(reader,'close');
  `,
  );
});
