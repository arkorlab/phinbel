import test from 'node:test';

import { checkWorker } from './worker-build.mjs';

test('Oxc decodes TypeScript syntax, comments and parser diagnostics', (t) =>
  checkWorker(
    t,
    "import {parseSync,parse} from 'oxc-parser';",
    `
  const source = '// about the answer\\nconst answer:number=6*7';
  for(const result of [parseSync('a.ts',source),await parse('a.ts',source)]){
    assert.deepEqual(result.errors,[]);
    assert.equal(result.program.body[0].declarations[0].id.name,'answer');
    assert.equal(result.comments[0].value.trim(),'about the answer');
  }
  assert.ok(parseSync('invalid.js','const ;').errors.length);
  `,
    /parser\.wasm32-wasip1-/,
  ));

test('Oxc minifies the source in both APIs', (t) =>
  checkWorker(
    t,
    "import {minify,minifySync} from 'oxc-minify';",
    `
  const source = 'function square(n) { return n * n; }';
  const {code}=await minify('square.js',source);
  assert.equal(minifySync('square.js',source).code,code);
  assert.ok(code.length<source.length);
  assert.match(code,/function square/);
  `,
    /minify\.wasm32-wasip1-/,
  ));

test('Oxc transforms and emits declarations without starting a thread', (t) =>
  checkWorker(
    t,
    "import {transform, transformSync, isolatedDeclarationSync} from 'oxc-transform';",
    `
  const source='export const item: string="hello";';
  const {code}=await transform('item.ts',source);
  assert.equal(transformSync('item.ts',source).code,code);
  assert.doesNotMatch(code,/: string/);
  assert.match(isolatedDeclarationSync('item.ts',source).code,/item: string/);
  `,
    /transform\.wasm32-wasip1-/,
  ));

test('Oxc resolution sees the current request’s files, including package.json', (t) =>
  checkWorker(
    t,
    "import fs from 'node:fs';import {ResolverFactory} from 'oxc-resolver';",
    `
  const path='/tmp/entry';
  assert.equal(fs.existsSync(path),false);
  fs.mkdirSync(path);
  fs.writeFileSync(path+'/package.json',JSON.stringify({main:'./main.ts'}));
  fs.writeFileSync(path+'/main.ts','export default 1');
  const resolver=new ResolverFactory({extensions:['.ts']});
  assert.equal(resolver.sync(path,'./main').path,path+'/main.ts');
  assert.equal((await resolver.async('/tmp','./entry')).path,path+'/main.ts');
  assert.ok(resolver.sync(path,'./missing').error);
  `,
    /resolver\.wasm32-wasi-/,
  ));

test('N-API image reads pixels, resizes a PNG and respects cancellation', (t) =>
  checkWorker(
    t,
    "import {Transformer} from '@napi-rs/image';import {encode,decode} from 'fast-png';",
    `
  const bytes=encode({data:new Uint8Array(32*32*4).fill(255),width:32,height:32});
  const image=new Transformer(Buffer.from(bytes));
  assert.equal(image.metadataSync().width,32);
  assert.equal((await image.metadata()).height,32);
  const controller=new AbortController();controller.abort();
  await assert.rejects(image.png({},controller.signal));
  const res=decode(await image.resize(8,8).png());
  assert.equal(res.width,8);
  assert.equal(res.height,8);
  assert.equal(res.data[0],255);
  `,
    /image\.wasm32-wasi-/,
  ));

test('N-API pinyin preserves the syllables in the asynchronous interface', (t) =>
  checkWorker(
    t,
    "import {pinyin,asyncPinyin} from '@napi-rs/pinyin';",
    `
  const words=pinyin('中文');
  assert.equal(words.length,2);
  assert.match(words[0],/^zh/);
  assert.deepEqual(await asyncPinyin('中文'),words);
  `,
    /pinyin\.wasm32-wasi-/,
  ));

test('Wasm tools round-trip a module and retain the public frozen constants', (t) =>
  checkWorker(
    t,
    "import {WasmModule,FUNCREF} from '@napi-rs/wasm-tools';",
    `
  const bytes=Uint8Array.of(0,97,115,109,1,0,0,0);
  const wasm=WasmModule.fromBuffer(bytes);
  assert.deepEqual([...wasm.emitWasm(false).slice(0,8)],[...bytes]);
  assert.ok(Object.isFrozen(FUNCREF));
  assert.throws(()=>WasmModule.fromBuffer(Uint8Array.of(4)));
  `,
    /walrus\.wasm32-wasi-/,
  ));
