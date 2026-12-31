import test from 'node:test';

import { checkWorker } from './worker-build.mjs';

// Build a legible, deterministic test bitmap without host fonts or network I/O.
const image = `const width=480,height=140, data=new Uint8Array(width*height*3).fill(255);
const alphabet={H:[17,17,17,31,17,17,17],E:[31,16,16,30,16,16,31],L:[16,16,16,16,16,16,31],O:[14,17,17,17,17,17,14]};
[...'HELLO'].forEach((letter,i)=>alphabet[letter].forEach((row,r)=>{
 for(let y=0;y<12;y++)for(let x=0;x<60;x++){
  if(row&(16>>(x/12))) {
   const start=((28+12*r+y)*width+48+80*i+x)*3;
   data.fill(0,start,start+3);
  }
 }
}));
const png=encode({width,height,channels:3,data});`;

test('Tesseract recognizes letters offline and keeps worker state separate', (t) =>
  checkWorker(
    t,
    `import {createWorker,PSM} from 'tesseract.js';
 import {encode} from 'fast-png';`,
    image +
      `const progress=[];
 const worker=await createWorker('eng',1,{logger:p=>progress.push(p.status)});
 try{
  await worker.setParameters({tessedit_pageseg_mode:PSM.SINGLE_BLOCK});
  const {data:result}=await worker.recognize(png);
  assert.equal(result.text.trim(),'HELLO');
  assert.ok(result.confidence>0);
  assert.ok(progress.includes('loading language traineddata'));
  await worker.writeText('memo','Hello');
  assert.equal((await worker.readText('memo')).data,'Hello');
  await worker.removeFile('memo');
 }finally{await worker.terminate();}
 await assert.rejects(createWorker('zzz'),/traineddata/);`,
    /tesseract-core.*\.wasm$/,
  ));

test('node-tesseract-ocr reads Worker files and rejects external executables', (t) =>
  checkWorker(
    t,
    `import fs from 'node:fs';
 import ocr from 'node-tesseract-ocr';
 import {encode} from 'fast-png';`,
    image +
      `fs.writeFileSync('/tmp/label.png',png);
 const result=await ocr.recognize('/tmp/label.png',{lang:'eng',psm:6});
 assert.equal(result.trim(),'HELLO');
 await assert.rejects(ocr.recognize(png,{binary:'other'}),/External/);`,
    /tesseract-core.*\.wasm$/,
  ));
