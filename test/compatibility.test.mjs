import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import test from 'node:test';

import { createResolver } from 'phinbel/core';

import { build, checkDeferredWorker, checkWorker } from './worker-build.mjs';
import { request, requests } from './workerd.mjs';

const require = createRequire(import.meta.url);

async function check(t, body, names, plain = false) {
  const { code, findings, modules } = await build(t, body, !plain);
  const replaced = new Set(findings.filter((f) => f.action === 'replace').map((f) => f.source));
  for (const name of names) assert.ok(replaced.has(name), name);
  const response = await request(code, [], plain ? '2025-10-01' : '2026-12-17', modules);
  assert.deepEqual(response, { status: 200, body: 'ok' });
}

test('generated JavaScript is scoped to the registered compiler and preserves bindings', async () => {
  const file = require.resolve('ajv/dist/compile/index.js');
  const source = await readFile(file, 'utf8');
  const resolver = createResolver();
  const output = resolver.transform(file, source);
  assert.match(output, /adapters\/generated\.js/);
  assert.equal(resolver.transform(file, output), undefined);
  assert.equal(resolver.transform(join(import.meta.dirname, 'index.js'), source), undefined);
  assert.equal(
    resolver.transform(file, 'function build(Function){ return new Function("return 1") }'),
    undefined,
  );
  assert.equal(
    resolver.transform(file, 'const note="new Function()"; Function.prototype.toString.call(f)'),
    undefined,
  );
  assert.equal(resolver.transform(file, 'const f = eval(code)'), undefined);
  for (const options of [
    { mode: 'audit' },
    { registry: false },
    { exclude: ['ajv'] },
    { overrides: { ajv: './custom.js' } },
  ])
    assert.equal(createResolver(options).transform(file, source), undefined);
});

test('doT only changes the published global probe and generated functions', async () => {
  const file = require.resolve('dot/doT.js');
  const source = await readFile(file, 'utf8');
  const resolver = createResolver();
  const result = resolver.transform(file, source);
  assert.doesNotMatch(result, /\(0,\s*eval\)/);
  assert.equal(resolver.transform(file, result), undefined);
  const probe = '(function(){ return this || (0,eval)("this"); }())';
  assert.equal(resolver.transform(file, `_globals = ${probe};`), undefined);
  assert.equal(resolver.transform(file, `var other; other = ${probe};`), undefined);
  assert.equal(resolver.transform(file, 'var _globals; _globals = (0,eval)(input);'), undefined);
  assert.equal(resolver.transform(require.resolve('dot'), source), undefined);
  for (const options of [{ mode: 'audit' }, { registry: false }, { exclude: ['dot'] }])
    assert.equal(createResolver(options).transform(file, source), undefined);
});

test('doT can first load during a request with no global code generation or shared HTML encoder', async (t) => {
  await checkDeferredWorker(
    t,
    `
    import doT from 'dot';
    import assert from 'node:assert/strict';
    export default { fetch() {
      assert.equal(doT.template('Hi {{=it.name}}')({ name: 'Ada' }), 'Hi Ada');
      const encode = doT.compile('{{!it.value}}');
      assert.equal(encode({value:'<a&>'}), '&#60;a&#38;&#62;');
      assert.equal(encode({value:'&#60;'}), '&#60;');
      assert.equal(Object.hasOwn(globalThis, '_encodeHTML'), false);
      return new Response('ok');
    }};
  `,
  );
});

const rendering = join(import.meta.dirname, 'fixtures/rendering');

test('the keyword lookup only replaces the published legacy Acorn generator', async () => {
  const jade = createRequire(join(rendering, 'package.json')).resolve('jade');
  const file = createRequire(createRequire(jade).resolve('with')).resolve('acorn');
  const source = await readFile(file, 'utf8');
  const resolver = createResolver();
  const result = resolver.transform(file, source);
  assert.doesNotMatch(result, /new Function\("str", f\)/);
  assert.equal(resolver.transform(file, result), undefined);
  assert.equal(
    resolver.transform(file, 'function makePredicate(f){return new Function("str", f)}'),
    undefined,
  );
  assert.equal(resolver.transform(require.resolve('acorn'), source), undefined);
  for (const options of [{ mode: 'audit' }, { registry: false }, { exclude: ['acorn'] }])
    assert.equal(createResolver(options).transform(file, source), undefined);
});

test('Jade can load its parser on demand and render escaped values and control flow', async (t) => {
  await checkDeferredWorker(
    t,
    `
    import jade from 'jade';
    import assert from 'node:assert/strict';
    export default { fetch() {
      const render = jade.compile('if show\\n  p= name\\nelse\\n  span Hidden');
      assert.equal(render({show:true,name:'<Ada>'}), '<p>&lt;Ada&gt;</p>');
      assert.equal(render({show:false}), '<span>Hidden</span>');
      assert.equal(jade.render('strong= user.name', {user:{name:'Mina'}}), '<strong>Mina</strong>');
      return new Response('ok');
    }};
    `,
    rendering,
  );
});

test('Pug and its promise helpers work on first import during fetch', async (t) => {
  await checkDeferredWorker(
    t,
    `
    import pug from 'pug';
    import PromiseImpl from 'promise';
    import assert from 'node:assert/strict';
    export default {async fetch() {
      assert.equal(pug.render('p Hi #{name}', {name:'<Ada>'}), '<p>Hi &lt;Ada&gt;</p>');
      const sum = PromiseImpl.denodeify(function(a,b,done) { done(null, this.base+a+b); }, 2);
      assert.equal(sum.length, 2);
      assert.equal(await sum.call({base:3},4,5,6), 12);
      const list = PromiseImpl.denodeify(function(...args) {
        const done = args.pop();
        done(null, args);
      });
      assert.equal(list.length, 3);
      assert.deepEqual(await list(), []);
      assert.deepEqual(await list(1,2,3,4), [1,2,3,4]);
      assert.equal(await PromiseImpl.denodeify(() => Promise.resolve(17))(), 17);
      await assert.rejects(async () => PromiseImpl.denodeify(done => done(new Error('missing')))(), /missing/);
      return new Response('ok');
    }};
    `,
    rendering,
  );
});

test('Sane loads its error templates during fetch and can start a request-local watcher', async (t) => {
  await checkDeferredWorker(
    t,
    `
    import sane from 'sane';
    import tmpl from 'tmpl';
    import fs from 'node:fs';
    import assert from 'node:assert/strict';
    export default {async fetch() {
      const render = tmpl('Hi {user.name}, {n + 1}!');
      assert.equal(render({user:{name:'Ada'},n:2}), 'Hi Ada, 3!');
      assert.equal(tmpl('line\\n{value}', {value:42}), 'line\\n42');
      const path = fs.mkdtempSync('/tmp/project-');
      fs.writeFileSync(path + '/sample.txt', 'sample');
      const watcher = sane(path);
      try {
        await new Promise((resolve,reject) => watcher.once('ready',resolve).once('error',reject));
      } finally {
        watcher.close();
        fs.rmSync(path, {recursive:true});
      }
      return new Response('ok');
    }};
    `,
    rendering,
  );
});

test('schema compilation and CSV conversion on a plain Worker leave the application Function alone', async (t) => {
  await check(
    t,
    `
  import Ajv from 'ajv';
  import {csvParse} from 'd3-dsv';
  import {validator} from '@exodus/schemasafe';
  export default {fetch(){
    const validate=new Ajv({allErrors:true}).compile({type:'array',items:{type:'integer', minimum:1}});
    const valid=validator({type:'object',properties:{a:{type:'boolean'}},required:['a']});
    if(!validate([1,2]) || validate([0,'x']) || validate.errors.length!==2)throw new Error('validator');
    if(!valid({a:false}) || valid({a:42}))throw new Error('schemasafe');
    const rows=csvParse('a,"b,b"\\nx,y\\nlast');
    if(rows[0]['b,b']!=='y' || rows[1]['b,b']!=='')throw new Error('DSV');
    try{ new Function('return 1')(); }catch(err){ if(err instanceof EvalError)return new Response('ok'); }
    throw new Error('application code generation changed');
  }}`,
    ['ajv', '@exodus/schemasafe', 'd3-dsv'],
    true,
  );
});

test('template compilers and Avro round-trip structured values on Workers', async (t) => {
  await check(
    t,
    `
  import ejs from 'ejs';
  import {Eta} from 'eta';
  import avro from 'avsc';
  export default {async fetch(){
    if(ejs.render('<% for(const s of items) { %><%= s %><% } %>',{items:['<','&']})!=='&lt;&amp;')throw new Error('escaping');
    if(await ejs.render('<%= await value %>',{value:Promise.resolve(42)},{async:true})!=='42')throw new Error('async template');
    if(new Eta().renderString('<%= it.name %>',{name:'Ada'})!=='Ada')throw new Error('eta');
    const type=avro.Type.forSchema({type:'record',name:'Person',fields:[{name:'name',type:'string'},{name:'n',type:'int'}]});
    const input={name:'雪',n:-3};
    if(!type.isValid(input) || type.isValid({name:'Ada'}) || type.fromBuffer(type.toBuffer(input)).name!=='雪')throw new Error('avro');
    return new Response('ok');
  }}`,
    ['ejs', 'eta', 'avsc'],
  );
});

test('SQL, bound values, transactions, blobs and snapshots work in workerd', async (t) => {
  await check(
    t,
    `
  import Database from 'better-sqlite3';
  import Local from 'libsql';
  import init from 'sql.js';
  import fs from 'node:fs';
  export default {async fetch(){
    const db=new Database(':memory:');
    db.exec('CREATE TABLE t (name TEXT UNIQUE, bytes BLOB, id INTEGER)');
    const insert=db.prepare('INSERT INTO t VALUES(@name, ?, :id)');
    const row={name:"O'Reilly",id:9007199254740993n};
    const tx=db.transaction(()=>{
      if(!db.inTransaction)throw new Error('missing transaction');
      const info=insert.run(row,Buffer.from([4,8]));
      if(info.changes!==1 || info.lastInsertRowid!==1)throw new Error('changes');
      const inner=db.transaction(()=>{insert.run({...row,name:'other'},Buffer.alloc(0));throw new Error('undo')});
      try{inner()}catch(e){if(e.message!=='undo')throw e}
    });
    tx.immediate();
    const [record]=db.prepare('SELECT * FROM t').safeIntegers().all();
    if(record.name!==row.name || record.id!==row.id || !Buffer.isBuffer(record.bytes)||record.bytes[1]!==8)throw new Error('row');
    try{tx();throw new Error('unique not enforced')}catch(e){if(e.code!=='SQLITE_CONSTRAINT_UNIQUE')throw e}
    if(db.inTransaction || db.prepare('SELECT count(*) FROM t').pluck().get()!==1)throw new Error('rollback');
    const copy=new Database(db.serialize());
    if(copy.prepare('SELECT name FROM t WHERE id=?').bind(row.id).raw().get()[0]!==row.name)throw new Error('backup');
    const local=new Local('file::memory:');
    if(local.prepare('SELECT 1 as n').columns()[0].name!=='n')throw new Error('columns');
    const SQL=await init();
    const original=new SQL.Database(copy.serialize());
    if(original.exec('SELECT name FROM t')[0].values[0][0]!==row.name)throw new Error('sql.js');
    const file='/tmp/test.db';
    const disk=Database(file);
    disk.exec('CREATE TABLE test(n INTEGER); BEGIN; INSERT INTO test VALUES(1); COMMIT');
    disk.close();
    const reopened=Database(file,{readonly:true});
    if(reopened.prepare('SELECT n FROM test').pluck().get()!==1)throw new Error('temporary file');
    for(const handle of [db,copy,local,original,reopened])handle.close();
    fs.unlinkSync(file);
    return new Response('ok');
  }}`,
    ['better-sqlite3', 'libsql', 'sql.js'],
  );
});

test('cold SQLite constructors and early RETURNING exits keep request files consistent', (t) =>
  checkDeferredWorker(
    t,
    `
    import assert from 'node:assert/strict';
    import Database from 'better-sqlite3';
    export default {fetch(){
      const file='/tmp/returning.db';
      const db=new Database(file);
      db.exec('CREATE TABLE t(n INTEGER UNIQUE)');
      const saved=()=>{
        const other=new Database(file,{readonly:true});
        try{return other.prepare('SELECT n FROM t ORDER BY n').pluck().all()}
        finally{other.close()}
      };
      const put=db.prepare('INSERT INTO t VALUES(?) RETURNING n').pluck();
      assert.equal(put.get(1),1);
      assert.deepEqual(saved(),[1]);
      const many=db.prepare('INSERT INTO t VALUES(2),(3) RETURNING n');
      for(const row of many.iterate()) break;
      assert.equal(many.busy,false);
      assert.deepEqual(saved(),[1,2,3]);
      const undo=db.transaction(()=>{
        assert.equal(put.get(4),4);
        assert.deepEqual(saved(),[1,2,3]);
        throw new Error('undo');
      });
      assert.throws(undo,/undo/);
      assert.deepEqual(saved(),[1,2,3]);
      assert.throws(()=>put.get(2),e=>e.code==='SQLITE_CONSTRAINT_UNIQUE');
      assert.equal(put.busy,false);
      db.exec('BEGIN; INSERT INTO t VALUES(4)');
      assert.throws(()=>db.prepare('INSERT OR ROLLBACK INTO t VALUES(1)').run(),/UNIQUE/);
      assert.equal(db.inTransaction,false);
      assert.equal(put.get(5),5);
      assert.deepEqual(saved(),[1,2,3,5]);
      db.exec('SAVEPOINT batch /* outer */; SAVEPOINT "nested;name"');
      put.get(9);
      db.exec('ROLLBACK /* keep outer */ TO "nested;name"; RELEASE "nested;name"');
      assert.equal(db.inTransaction,true);
      assert.deepEqual(saved(),[1,2,3,5]);
      assert.throws(()=>db.exec('INSERT OR FAIL INTO t VALUES(6),(1)'),/UNIQUE/);
      assert.equal(db.inTransaction,true);
      assert.deepEqual(saved(),[1,2,3,5]);
      db.exec('RELEASE batch');
      assert.deepEqual(saved(),[1,2,3,5,6]);
      assert.throws(()=>db.exec('INSERT OR FAIL INTO t VALUES(7),(1)'),/UNIQUE/);
      assert.deepEqual(saved(),[1,2,3,5,6,7]);
      db.close();
      return new Response('ok');
    }};
  `,
  ));

test('database bindings and errors do not silently change data', () => {
  const Database = require('../dist/adapters/sqlite/better.cjs');
  const db = Database(':memory:');
  try {
    const q = db.prepare("SELECT '?' as a, :x as b, @x as c, ? as d /* ? */ -- @a");
    assert.deepEqual(q.get({ x: 2 }, [3]), { a: '?', b: 2, c: 2, d: 3 });
    assert.throws(() => q.get({ x: 1 }), RangeError);
    assert.throws(() => q.get({}, 2), RangeError);
    assert.throws(() => q.get({ x: 1 }, 2, 3), RangeError);
    assert.throws(() => q.get({ x: 1 }, true), TypeError);
    assert.throws(() => q.get({ x: 1 }, 2n ** 63n), RangeError);
    assert.throws(() => db.prepare('SELECT 1; SELECT 2'), RangeError);
    assert.throws(() => db.transaction(async () => {})(), TypeError);
    assert.equal(db.inTransaction, false);
    assert.throws(() => Database('saved.db'), /memory|temporary/);
    assert.throws(() => Database('/tmp/../unsafe.db'), /memory|temporary/);
  } finally {
    db.close();
  }
  assert.throws(() => db.prepare('SELECT 1'), /not open/);
});

test('image operations produce decodable pixels and independent clones', async (t) => {
  await check(
    t,
    `
  import sharp from 'sharp';
  export default {async fetch(){
    const input=Buffer.from([255,0,0,0,255,0,0,0,255,255,255,255]);
    const original=sharp(input,{raw:{width:2,height:2,channels:3}});
    const large=await original.clone().resize(4,4,{kernel:'nearest'}).ensureAlpha(.5).png().toBuffer({resolveWithObject:true});
    const meta=await sharp(large.data).metadata();
    if(meta.format!=='png'||meta.width!==4||meta.height!==4||!meta.hasAlpha||large.info.channels!==4)throw new Error('metadata');
    const pixels=await sharp(large.data).extract({left:2,top:0,width:1,height:1}).raw().toBuffer();
    if(pixels.toString('hex')!=='00ff0080')throw new Error('pixel');
    const jpeg=await original.jpeg({quality:90}).toBuffer();
    if((await sharp(jpeg).metadata()).width!==2)throw new Error('jpeg');
    const image=sharp({create:{width:9,height:4,channels:4,background:'#0080ff'}});
    const png=await new Promise((res,rej)=>image.resize(2,2).png().toBuffer((e,b)=>e?rej(e):res(b)));
    if((await sharp(png).raw().toBuffer()).toString('hex')!=='0080ffff'.repeat(4))throw new Error('create');
    return new Response('ok');
  }}`,
    ['sharp'],
  );
});

test('linked WebP encoders and decoders work without import.meta.url on the legacy module registry', async (t) => {
  const { code, modules } = await build(
    t,
    `
    import sharp from 'sharp';
    import assert from 'node:assert/strict';
    export default { async fetch() {
      assert.equal(import.meta.url, undefined);
      const input = Buffer.from('ff000000ff000000ff', 'hex');
      const data = await sharp(input, {raw:{width:3,height:1,channels:3}})
        .webp({lossless:true}).toBuffer();
      assert.equal(data.toString('ascii',8,12), 'WEBP');
      assert.deepEqual(await sharp(data).raw().toBuffer(), input);
      return new Response('ok');
    }};
  `,
  );
  for (const [date, flags] of [
    ['2025-10-01', ['nodejs_compat']],
    ['2026-08-04', []],
    ['2026-12-17', ['legacy_module_registry']],
  ]) {
    for (const result of await requests(code, flags, date, modules))
      assert.deepEqual(result, { status: 200, body: 'ok' }, date);
  }
});

test('sharp reads native WebP, preserves raw bands and writes static images in the request', (t) =>
  checkWorker(
    t,
    `import sharp from "sharp"; import fs from "node:fs"; import jpeg from "jpeg-js";`,
    `
    const raw = Buffer.from("ff000000ff000000ffffffff000000ffa500","hex");
    const rgba = Buffer.from("ff00008000ff00ff0000ff10ffffffff000000ffffa500ee","hex");
    const input = sharp(raw,{raw:{width:3,height:2,channels:3}});
    assert.deepEqual(await input.toBuffer(),raw);
    const gray=await input.clone().greyscale().raw().toBuffer();
    assert.deepEqual([...gray.subarray(0,5)],[127,220,76,255,0]);
    const created = sharp({create:{width:1,height:1,channels:4,background:'#808080'}});
    assert.deepEqual(await created.toBuffer(),Buffer.from([128,128,128,255]));

    // Lossless fixtures encoded by sharp 0.35.6 on Node. Include real partial alpha.
    for (const [expected,fixture] of [
      [raw,'UklGRjQAAABXRUJQVlA4TCgAAAAvAkAAAC8gECD4/7BpY/4FBEX+jzb/AbHFbAkUpG3A4u4pWUT/4+oA'],
      [rgba,'UklGRkIAAABXRUJQVlA4TDYAAAAvAkAAEC9AkG3T+XOc8xoCgiL/RxMQFPk/Gpm0TS3UaJn/Z4EfPEW3ERSkbcDi7jlYRP/j8QA='],
    ]) {
      const image=sharp(Buffer.from(fixture,'base64'));
      const meta=await image.metadata();
      assert.deepEqual([meta.format,meta.width,meta.height,meta.channels,meta.hasAlpha],
        ['webp',3,2,expected.length/6,expected === rgba]);
      const encoded=await image.clone().webp({lossless:true,effort:1}).toBuffer();
      assert.equal(encoded.toString('ascii',8,12),'WEBP');
      assert.deepEqual(await sharp(encoded).raw().toBuffer(),expected);
    }
    const path='/tmp/converted.webp';
    const info=await new Promise((resolve,reject)=>input.clone().flip().rotate(90)
      .toFormat('webp',{lossless:true}).toFile(path,(err,v)=>err?reject(err):resolve(v)));
    assert.deepEqual([info.format,info.width,info.height,info.size],
      ['webp',2,3,fs.statSync(path).size]);
    const reordered=(indexes)=>Buffer.concat(indexes.map(i=>raw.subarray(3*i,3*i+3)));
    assert.deepEqual(await sharp(path).raw().toBuffer(),reordered([0,3,1,4,2,5]));
    assert.deepEqual(await input.clone().rotate(-90).raw().toBuffer(),reordered([2,5,1,4,0,3]));
    assert.deepEqual(await input.clone().rotate(90).rotate(180).flop().raw().toBuffer(),reordered([3,4,5,0,1,2]));
    assert.deepEqual(await input.toBuffer(),raw);
    const saved=await sharp(path).toFile('/tmp/out.PNG');
    assert.equal(saved.format,'png');
    assert.deepEqual(await sharp('/tmp/out.PNG').raw().toBuffer(),reordered([0,3,1,4,2,5]));
    await assert.rejects(sharp(path).toFile('/tmp/./converted.webp'),/same file/);
    await assert.rejects(input.toFile('/tmp/no-extension'),/Unsupported output format/);
    await assert.rejects(input.clone().raw().toFile('/tmp/out.png'),/Unsupported output format/);
    assert.throws(()=>input.clone().rotate(45),/90/);
    assert.throws(()=>input.clone().webp({quality:0}),RangeError);
    assert.throws(()=>input.clone().webp({animation:true}),/Unsupported/);
    const jpg=jpeg.encode({width:3,height:2,data:rgba},90).data;
    const exif=Buffer.from('ffe1002245786966000049492a0008000000010012010300010000000600000000000000','hex');
    const rotated=sharp(Buffer.concat([jpg.subarray(0,2),exif,jpg.subarray(2)]));
    assert.equal((await rotated.metadata()).orientation,6);
    const result=await rotated.rotate().png().toBuffer({resolveWithObject:true});
    assert.deepEqual([result.info.width,result.info.height],[2,3]);
    `,
    /webp_dec.*\.wasm$/,
  ));
