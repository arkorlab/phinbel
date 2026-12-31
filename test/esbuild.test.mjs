import test from 'node:test';

import { checkWorker } from './worker-build.mjs';

test('esbuild uses the linked compiler for asynchronous and synchronous transforms', async (t) => {
  await checkWorker(
    t,
    `
    import {transform, transformSync} from 'esbuild';
    import {version, formatMessagesSync} from 'esbuild-wasm';
  `,
    `
    assert.equal(version,'0.28.2');
    const input='export const square=(x: number) => x*x;';
    const options={loader:"ts",format:"esm",minify:true,sourcemap:"external",sourcefile:"power.ts"};
    const sync=transformSync(input,options);
    const result=await transform(input,options);
    assert.deepEqual(sync,result);
    assert.match(sync.code,/export/);
    assert.equal(sync.code.includes(': number'),false);
    assert.deepEqual(JSON.parse(sync.map).sources,['power.ts']);
    const errors=await transform('let =',{logLevel:'silent'}).catch(e=>e.errors);
    assert.equal(errors.length,1);
    assert.match(formatMessagesSync(errors,{kind:"error",color:false})[0],/ERROR/);
  `,
    /esbuild.*\.wasm$/,
  );
});

test('esbuild bundles request-local sources to memory and to disk', async (t) => {
  await checkWorker(
    t,
    `
    import fs from 'node:fs';
    import {build, buildSync} from 'esbuild';
  `,
    `
    fs.writeFileSync('/tmp/main.ts','import {n} from "./data"; export const result=n+1;');
    fs.writeFileSync('/tmp/data.ts','export const n:number=41;');
    const options={absWorkingDir:'/tmp',entryPoints:['main.ts'],bundle:true,format:'esm',outfile:'out/main.js',metafile:true,logLevel:'silent'};
    const r=buildSync({...options,write:false});
    assert.equal(fs.existsSync('/tmp/out/main.js'),false);
    assert.match(r.outputFiles[0].text,/41/);
    assert.ok(r.metafile.inputs['data.ts']);
    fs.writeFileSync('/tmp/data.ts','export const n:number=84;');
    await build({...options,write:true});
    assert.match(fs.readFileSync('/tmp/out/main.js','utf8'),/84/);
    await assert.rejects(build({...options,entryPoints:['missing.ts']}),e=>e.errors.length>0);
  `,
    /esbuild.*\.wasm$/,
  );
});

test('esbuild asynchronous plugins can provide virtual entry points', async (t) => {
  await checkWorker(
    t,
    `import {build} from 'esbuild-wasm';`,
    `
    const result=await build({
      entryPoints:['virtual:one'],write:false,bundle:true,format:'esm',logLevel:'silent',
      plugins:[{name:'test',setup(b){
        b.onResolve({filter:/^virtual:/},({path})=>({path,namespace:'virtual'}));
        b.onLoad({filter:/.*/,namespace:'virtual'},async()=>({loader:'ts',contents:'export const token:string="from plugin";'}));
      }}]
    });
    assert.match(result.outputFiles[0].text,/from plugin/);
  `,
    /esbuild.*\.wasm$/,
  );
});
