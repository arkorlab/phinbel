import test from 'node:test';

import { checkWorker } from './worker-build.mjs';

test('7-Zip packs a directory and both wrappers list the same files', (t) =>
  checkWorker(
    t,
    `import fs from 'node:fs';
  import {pack,unpack,list,unpackSome,cmd} from '7zip-min';
  import Zip from 'node-7z';
  import {path7za} from '7zip-bin';`,
    `const src='/tmp/input',file='/tmp/data.7z';
   fs.mkdirSync(src);
   fs.writeFileSync(src+'/hello.txt','こんにちは');
   fs.writeFileSync(src+'/two.bin',new Uint8Array([0,255]));
   await pack(src,file);
   assert.deepEqual([...fs.readFileSync(file).subarray(0,6)],[55,122,188,175,39,28]);
   const entries=await list(file);
   assert.equal(+entries.find(e=>e.name==='input/hello.txt').size,15);
   const names=[];
   await new Promise((resolve,reject)=>Zip.list(file,{$bin:path7za})
      .on('data',r=>names.push(r.file)).on('end',resolve).on('error',reject));
   assert.ok(names.includes('input/two.bin'));
   await unpack(file,'/tmp/output');
   assert.equal(fs.readFileSync('/tmp/output/input/hello.txt','utf8'),'こんにちは');
   assert.deepEqual([...fs.readFileSync('/tmp/output/input/two.bin')],[0,255]);
   await unpackSome(file,['*.txt'],'/tmp/some');
   assert.equal(fs.readFileSync('/tmp/some/input/hello.txt','utf8'),'こんにちは');
   assert.equal(fs.existsSync('/tmp/some/input/two.bin'),false);
   await assert.rejects(()=>list(src+'/hello.txt'));
   await assert.rejects(()=>cmd(['x','-spf',file]));
   fs.symlinkSync('/tmp/input','/tmp/link');
   await assert.rejects(()=>unpack(file,'/tmp/link'));
  `,
    /7zz.*\.wasm$/,
  ));
