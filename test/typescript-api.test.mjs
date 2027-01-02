import test from 'node:test';

import { checkWorker } from './worker-build.mjs';

test('TypeScript 7 sync API handles single files and diagnostics, but rejects native snapshots', async (t) => {
  await checkWorker(
    t,
    `
    import fs from 'node:fs';
    import { API, ModuleKind, ScriptTarget } from 'typescript/sync';
  `,
    `
    const api=new API();
    try{
      const source='export const n:number=42;';
      const result=api.transpileModule(source,{fileName:'test.ts',compilerOptions:{module:ModuleKind.CommonJS,target:ScriptTarget.ES2017,sourceMap:true}});
      assert.equal(JSON.parse(result.sourceMapText).file,'test.js');
      assert.match(result.outputText,/exports.n = 42/);
      const invalid=api.transpileModule('const n = ;',{fileName:'bad.ts',reportDiagnostics:true});
      assert.equal(invalid.diagnostics[0].code,1109);
      assert.equal(invalid.diagnostics[0].fileName,'/bad.ts');
      assert.deepEqual(invalid.diagnostics[0].startPosition,{line:0,character:10});
      fs.writeFileSync('/tmp/a.ts',source);
      assert.match(api.transpileDeclarationFromFile('/tmp/a.ts').outputText,/declare const n: number/);
      assert.throws(()=>api.client.apiRequest('createSnapshot',{}),/requires a compiler transport/);
    }finally{api.close();}
    assert.throws(()=>api.transpileModule('1'),/closed/);
  `,
  );
});

test('TypeScript 7 async API handles batches and respects an injected transport', async (t) => {
  await checkWorker(
    t,
    `import {API} from 'typescript/async';`,
    `
    const api=new API();
    try{
      const results=await Promise.all([api.transpileModule('const a: number = 42;'),api.transpileDeclaration('export const value: string="ok";')]);
      assert.match(results[0].outputText,/a = 42/);
      assert.match(results[1].outputText,/declare const value: string/);
    }finally{await api.close();}
    const calls=[];
    const custom=new API({transport:{
      async request(method) {
        calls.push(method);
        return {value:JSON.stringify(method==='initialize'?{currentDirectory:'/tmp',caseSensitivity:1}:{outputText:'my compiler'})};
      }, async close(){calls.push('close')}
    }});
    assert.equal((await custom.transpileModule('let a;')).outputText,'my compiler');
    await custom.close();
    assert.deepEqual(calls,['initialize','transpileModule','close']);
  `,
  );
});

test('schema generation loads standard types and disposes its temporary program', async (t) => {
  await checkWorker(
    t,
    `
    import fs from 'node:fs';
    import {createGenerator} from 'ts-json-schema-generator';
  `,
    `
    const path='/tmp/item.ts';
    fs.writeFileSync(path,'export interface Item {name:string; count?:number; ids: Array<number>}');
    const generator=createGenerator({path, type:'Item'});
    const schema=generator.createSchema('Item');
    const item=schema.definitions.Item;
    assert.deepEqual(item.required.sort(),['ids','name']);
    assert.equal(item.properties.ids.items.type,'number');
    assert.equal(item.properties.name.type,'string');
    generator.dispose();
    assert.throws(()=>generator.createSchema('Item'),/disposed/);
  `,
  );
});

test('Twoslash obtains hover information from the JavaScript compiler', async (t) => {
  await checkWorker(
    t,
    `import {runTwoSlash} from 'shiki-twoslash';`,
    `
    const result=runTwoSlash("const n=42;\\n//    ^?",'ts');
    assert.match(result.queries[0].text,/42/);
    assert.ok(result.playgroundURL.includes('play'));
  `,
  );
});

test('OpenAPI templates emit the declared types and endpoint', async (t) => {
  await checkWorker(
    t,
    `import {generateApi} from 'swagger-typescript-api';`,
    `
    const schema={openapi:'3.0.3',info:{title:'Samples',version:'1.0.0'},components:{schemas:{
      Product:{type:'object',required:['title'],properties:{title:{type:'string'}}}
    }},paths:{'/products':{get:{operationId:'listProducts',responses:{200:{description:'ok',content:{
      'application/json':{schema:{type:'array',items:{$ref:'#/components/schemas/Product'}}}
    }}}}}}};
    const output=await generateApi({spec:schema,silent:true,output:false});
    const types=output.files.map(f=>f.fileContent).join('\\n');
    assert.match(types,/interface Product/);
    assert.match(types,/title: string/);
    assert.ok(types.includes('/products'));
  `,
  );
});
