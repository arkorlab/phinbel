import test from 'node:test';

import { checkWorker } from './worker-build.mjs';

test('NodeFS keeps local file methods, ancestor lookup and compatible Parcel hashes', async (t) => {
  await checkWorker(
    t,
    `
    import parcel from '@parcel/fs';
    import rust from '@parcel/rust';
    import fs from 'node:fs';
  `,
    `
    const disk=new parcel.NodeFS();
    const root='/tmp/fixture';
    await disk.mkdirp(root+'/src');
    await disk.writeFile(root+'/package.json','{"type":"module"}');
    assert.equal(await disk.readFile(root+'/package.json','utf8'),'{"type":"module"}');
    assert.equal(disk.findAncestorFile(['package.json'],root+'/src',root),root+'/package.json');
    assert.equal(disk.findFirstFile(['/tmp/absent',root+'/package.json']),root+'/package.json');
    const h=new rust.Hash();
    h.writeString('a');h.writeBuffer(Buffer.from('bc'));
    assert.equal(h.finish(),'78af5f94892f3950');
    assert.equal(rust.hashString(''),'2d06800538d394c2');
    assert.equal(rust.hashBuffer(Buffer.from('hello')),'9555e8555c62dcfd');
    await disk.unlink(root+'/package.json');
    assert.equal(fs.existsSync(root+'/package.json'),false);
  `,
  );
});

test('Panda reads a trusted TypeScript config with local imports and honors overrides', async (t) => {
  await checkWorker(
    t,
    `
    import {loadConfigAndCreateContext} from '@pandacss/node';
    import fs from 'node:fs';
  `,
    `
    const cwd='/tmp/app';
    fs.mkdirSync(cwd);
    fs.writeFileSync(cwd+'/settings.ts','export const dir: string="my-style";');
    fs.writeFileSync(cwd+'/panda.config.ts','import {dir} from "./settings";export default {include:[],outdir:dir};');
    const ctx=await loadConfigAndCreateContext({cwd,config:{jsxFramework:'solid'}});
    assert.equal(ctx.config.outdir,'my-style');
    assert.equal(ctx.config.jsxFramework,'solid');
    assert.equal(ctx.config.cwd,cwd);
    fs.writeFileSync(cwd+'/settings.ts','export const dir="new-style";');
    const next=await loadConfigAndCreateContext({cwd});
    assert.equal(next.config.outdir,'new-style');
  `,
  );
});

const input = `
  const root='/tmp/source';
  fs.mkdirSync(root);
  const entry=root+'/main.ts';
  fs.writeFileSync(root+'/other.ts','export const n: number=5123;');
  fs.writeFileSync(entry,'import {n} from "./other";console.log(n);');
`;

test('ncc and tsdown bundle actual imports to memory and disk and report unsupported settings', async (t) => {
  await checkWorker(
    t,
    `
    import ncc from '@vercel/ncc';
    import {build,defineConfig} from 'tsdown';
    import fs from 'node:fs';
  `,
    input +
      `
    const result=await ncc(entry,{quiet:true,cache:false,sourceMap:true});
    assert.match(result.code,/5123/);
    assert.ok(JSON.parse(result.map).sources.some(p=>p.endsWith('other.ts')));
    assert.ok(result.assets['index.js.map']);
    const opts=defineConfig({entry:{app:entry},cwd:root,outDir:'output',format:['esm','cjs'],config:false,dts:false,clean:false});
    const {bundles}=await build(opts);
    assert.equal(bundles.length,1);
    for(const ext of ['.mjs','.cjs']){
      const output=fs.readFileSync(root+'/output/app'+ext,'utf8');
      assert.ok(output.includes('5123')&&bundles[0].chunks.some(c=>c.code===output));
    }
    await assert.rejects(ncc(entry,{watch:true}),/watch/);
    await assert.rejects(build({...opts,dts:true}),/dts/);
    await assert.rejects(build({...opts,entry:['absent.ts']}),e=>e.errors.length>0);
  `,
    /esbuild.*\.wasm$/,
  );
});

test('basic Parcel and Rspack compilers emit bundles, report files and release their state', async (t) => {
  await checkWorker(
    t,
    `
    import {Parcel,BuildError} from '@parcel/core';
    import {rspack} from '@rspack/core';
    import fs from 'node:fs';
    import {promisify} from 'node:util';
  `,
    input +
      `
    const options={entries:entry,projectRoot:root,defaultTargetOptions:{distDir:'output',outputFormat:'esmodule'}};
    const result=await new Parcel(options).run();
    assert.equal(result.type,'buildSuccess');
    const [out]=result.bundleGraph.getBundles();
    assert.equal(out.filePath,root+'/output/main.js');
    assert.equal(out.getMainEntry().filePath,entry);
    assert.match(fs.readFileSync(out.filePath,'utf8'),/5123/);
    await assert.rejects(new Parcel({...options,entries:'/tmp/missing.ts'}).run(),BuildError);
    const compiler=rspack({entry:{app:entry},mode:'development',context:root,output:{path:root+'/build',filename:'[name].js'}});
    const run=promisify(compiler.run.bind(compiler));
    const stats=await run();
    assert.equal(stats.hasErrors(),false);
    assert.equal(stats.toJson().assets[0].name,'app.js');
    assert.match(fs.readFileSync(root+'/build/app.js','utf8'),/5123/);
    fs.writeFileSync(entry,'const = ;');
    const bad=await run();
    assert.ok(bad.hasErrors());
    assert.match(bad.toJson().errors[0].message,/expected/i);
    await promisify(compiler.close.bind(compiler))();
    await assert.rejects(run(),/closed/);
  `,
    /esbuild.*\.wasm$/,
  );
});
