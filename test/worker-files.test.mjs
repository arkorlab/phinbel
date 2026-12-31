import assert from 'node:assert/strict';
import test from 'node:test';

import { build } from './worker-build.mjs';
import { request } from './workerd.mjs';

async function check(t, source) {
  const { code, modules } = await build(t, source);
  const result = await request(code, [], '2026-12-17', modules);
  assert.deepEqual(result, { status: 200, body: 'ok' });
}

test('trusted module loaders resolve siblings, handle cycles and keep fresh imports isolated', async (t) => {
  await check(
    t,
    `
    import assert from 'node:assert/strict';
    import fs from 'node:fs';
    import {createRequire} from 'node:module';
    import all from 'require-all';
    import directory from 'require-directory';
    import fromString from 'require-from-string';
    import from from 'import-from';
    import resolve from 'resolve-from';
    import cwd from 'resolve-cwd';
    import fresh from 'import-fresh';
    import {createJiti} from 'jiti';
    import {tsImport} from 'tsx/esm/api';
    const load=fresh(import.meta.url);
    export default {async fetch(){
      const dir='/tmp/config', path=dir+'/a.js';
      fs.mkdirSync(dir);
      fs.writeFileSync(path,'exports.a=5; exports.b=require("./b").n;');
      fs.writeFileSync(dir+'/b.js','exports.n=require("./a").a+require("./n.json");');
      fs.writeFileSync(dir+'/n.json','4');
      assert.equal(cwd(path),path);
      assert.equal(resolve(dir,'./a'),path);
      assert.equal(resolve.silent(dir,'./missing'),undefined);
      assert.equal(from(dir,'./a').b,9);
      assert.equal(from.silent(dir,'./missing'),undefined);
      assert.equal(all(dir).a.b,9);
      const m={filename:dir+'/test.js',require:createRequire(import.meta.url)};
      assert.equal(directory(m,dir).a.b,9);
      assert.equal(fromString('module.exports = require("./n.json") + 3',m.filename),7);
      assert.equal((await load(path)).default.b,9);
      fs.writeFileSync(dir+'/n.json','8');
      assert.equal((await load(path)).default.b,13);
      fs.writeFileSync(dir+'/val.ts','export const n: number = 21;');
      const ts=dir+'/answer.ts';
      fs.writeFileSync(ts,'import { n } from "./val"; export const answer: number = n*2; export default n;');
      const jiti=createJiti(import.meta.url,{fsCache:false});
      assert.equal((await jiti.import(ts)).answer,42);
      assert.equal(await jiti.import(ts,{default:true}),21);
      assert.equal((await tsImport(ts,import.meta.url)).answer,42);
      assert.throws(()=>fromString('module.exports = ;'));
      return new Response('ok');
    }}`,
  );
});

test('GraphQL loaders honor absolute and relative paths, globs, exclusions and local CJS data', async (t) => {
  await check(
    t,
    `
    import assert from 'node:assert/strict';
    import fs from 'node:fs';
    import {loadFiles,loadFilesSync} from '@graphql-tools/load-files';
    import {CodeFileLoader} from '@graphql-tools/code-file-loader';
    import {JsonFileLoader} from '@graphql-tools/json-file-loader';
    import {parse} from 'graphql';
    export default {async fetch(){
      const dir='/tmp/schemas';
      fs.mkdirSync(dir);
      fs.writeFileSync(dir+'/one.graphql','type Query { get: Int }');
      fs.writeFileSync(dir+'/two.graphql','type Other { name: String }');
      const pattern=dir+'/*.graphql';
      assert.equal((await loadFiles(pattern)).length,2);
      assert.equal(loadFilesSync(pattern).length,2);
      const [schema]=await loadFiles([pattern,'!'+dir+'/two.graphql']);
      assert.equal(schema.definitions[0].name.value,'Query');
      assert.equal((await loadFiles('*.graphql',{globOptions:{cwd:dir}})).length,2);
      const file=dir+'/schema.cjs', json=dir+'/schema.json';
      fs.writeFileSync(file,'module.exports="type Test { n: Int! }";');
      fs.writeFileSync(json,JSON.stringify(parse('{n}')));
      const loader=new CodeFileLoader();
      const [doc]=await loader.load(file,{noPluck:true});
      assert.equal(doc.document.definitions[0].name.value,'Test');
      assert.equal(loader.loadSync(file,{noPluck:true}).length,1);
      assert.equal((await new JsonFileLoader().load(json,{})).length,1);
      return new Response('ok');
    }}`,
  );
});

test('archive extraction retains the ZIP contents and force deletion tolerates missing paths', async (t) => {
  await check(
    t,
    `
    import assert from 'node:assert/strict';
    import fs from 'fs-extra';
    import compressing from 'compressing';
    export default {async fetch(){
      const dest='/tmp/out';
      await fs.remove(dest);
      fs.removeSync(dest);
      fs.writeFileSync('/tmp/hello.txt','hello');
      await compressing.zip.compressFile('/tmp/hello.txt','/tmp/test.zip');
      await compressing.zip.uncompress('/tmp/test.zip',dest);
      assert.equal(fs.readFileSync(dest+'/hello.txt','utf8'),'hello');
      await fs.remove(dest);
      assert.equal(fs.existsSync(dest),false);
      return new Response('ok');
    }}`,
  );
});
