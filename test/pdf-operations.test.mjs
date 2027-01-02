import test from 'node:test';

import { checkWorker } from './worker-build.mjs';

const imports = `
  import {PDFDocument} from 'pdfkit';
  import {toBytes} from 'pdfkit/output';
  import fs from 'node:fs';
  import {promisify} from 'node:util';
`;
const document = `
  const doc=new PDFDocument({size:[144,96],margin:0});
  const pending=toBytes(doc);
  doc.rect(0,0,70,50).fill('red');
  doc.fillColor('black').text('First page',15,60);
  doc.addPage().rect(0,0,70,50).fill('blue');
  doc.fillColor('black').text('Second page',15,60);
  doc.end();
  const bytes=Buffer.from(await pending);
  const source='/tmp/check.pdf';
  fs.writeFileSync(source,bytes);
`;

test('PDF text APIs use the right page range and keep output files and errors local', async (t) => {
  await checkWorker(
    t,
    imports +
      `
    import extract from 'pdf-text-extract';
    import pdf from 'pdf-to-text';
    import {Poppler} from 'node-poppler';
  `,
    document +
      `
    const parts=await promisify(extract)(source);
    assert.deepEqual(parts.map(s=>s.trim()),['First page','Second page']);
    const second=await promisify(pdf.pdfToText)(source,{from:2,to:2});
    assert.equal(second.trim(),'Second page');
    assert.equal((await promisify(pdf.info)(source)).pages,2);
    const poppler=new Poppler();
    assert.equal(await poppler.pdfToText(bytes,undefined,{lastPageToConvert:1}),'First page');
    const output='/tmp/second.txt';
    await poppler.pdfToText(source,output,{firstPageToConvert:2});
    assert.equal(fs.readFileSync(output,'utf8').trim(),'Second page');
    await assert.rejects(poppler.pdfToText(bytes,undefined,{firstPageToConvert:3}),/page range/);
    const ac=new AbortController();ac.abort();
    await assert.rejects(poppler.pdfToText(source,undefined,{},{signal:ac.signal}),{name:'AbortError'});
    await assert.rejects(promisify(extract)('/tmp/missing.pdf'),{code:'ENOENT'});
  `,
    /pdfium.*\.wasm$/,
  );
});

test('PDFImage and pdf2pic address the same page with different index bases', async (t) => {
  await checkWorker(
    t,
    imports +
      `
    import {PDFImage} from 'pdf-image';
    import {fromBuffer,fromPath} from 'pdf2pic';
    import {decode} from 'fast-png';
  `,
    document +
      `
    const first=new PDFImage(source,{convertOptions:{'-density':'144'}});
    assert.equal(Number(await first.numberOfPages()),2);
    const rendered=decode(fs.readFileSync(await first.convertPage(0)));
    assert.deepEqual([rendered.width,rendered.height],[288,192]);
    assert.deepEqual([...rendered.data.slice(0,4)],[255,0,0,255]);
    const convert=fromBuffer(bytes,{format:'png',width:72,height:48,density:72});
    convert.setGMClass(true);
    const out=await convert(2,{responseType:'buffer'});
    const next=decode(out.buffer);
    assert.deepEqual([next.width,next.height],[72,48]);
    assert.deepEqual([...next.data.slice(0,4)],[0,0,255,255]);
    const all=await fromPath(source,{format:'png',width:72,height:48}).bulk(-1,{responseType:'base64'});
    assert.deepEqual(all.map(image=>image.page),[1,2]);
    assert.deepEqual([...decode(Buffer.from(all[0].base64,'base64')).data.slice(0,4)],[255,0,0,255]);
    await assert.rejects(first.convertPage(2),/page index/);
  `,
    /pdfium.*\.wasm$/,
  );
});

test('image command builders support file and buffer input, dimensions and output codecs', async (t) => {
  await checkWorker(
    t,
    `
    import gm from 'gm';
    import im from 'imagemagick';
    import fs from 'node:fs';
    import {promisify} from 'node:util';
    import {encode,decode} from 'fast-png';
  `,
    `
    const image=encode({width:20,height:12,channels:3,data:new Uint8Array(20*12*3).fill(85)});
    const png=Buffer.from(image);
    const m=gm.subClass({imageMagick:true})(png,'input.png');
    assert.deepEqual(await promisify(m.size.bind(m))(),{width:20,height:12});
    m.resize(10,6,'!').crop(4,4,1,1);
    const cropped=decode(await promisify(m.toBuffer.bind(m))('png'));
    assert.deepEqual([cropped.width,cropped.height],[4,4]);
    assert.equal(cropped.data[0],85);
    const path='/tmp/sample.png';fs.writeFileSync(path,png);
    const details=await promisify(im.identify)(path);
    assert.deepEqual([details.format,details.width,details.height],['PNG',20,12]);
    const dest='/tmp/small.jpg';
    await promisify(im.resize)({srcPath:path,dstPath:dest,width:10,height:6,format:'jpg'});
    assert.equal((await promisify(im.identify)(dest)).width,10);
    await assert.rejects(promisify(im.convert)([path,'-not-implemented',dest]),/Unsupported image/);
  `,
  );
});

test('WebP round trips colors, leaves DOM globals alone, and metadata reads actual EXIF tags', async (t) => {
  await checkWorker(
    t,
    `
    import webp from 'webp-converter';
    import {ExifTool} from 'exiftool-vendored';
    import {encode,decode} from 'fast-png';
    import fs from 'node:fs';
    import jpeg from 'jpeg-js';
  `,
    `
    const globals=[globalThis.ImageData,globalThis.location];
    const data=Buffer.alloc(13*19*4);
    for(let i=0;i<data.length;i+=4)data.set([244,10,60,255],i);
    const path='/tmp/source.png';
    fs.writeFileSync(path,encode({width:13,height:19,channels:4,data}));
    await webp.cwebp(path,'/tmp/result.webp','-lossless');
    await webp.dwebp('/tmp/result.webp','/tmp/out.png','-o');
    const out=decode(fs.readFileSync('/tmp/out.png'));
    assert.deepEqual([out.width,out.height],[13,19]);
    assert.deepEqual(Buffer.from(out.data),data);
    assert.deepEqual([globalThis.ImageData,globalThis.location],globals);
    await assert.rejects(webp.cwebp(path,'/tmp/out.webp','-q 110'),RangeError);
    const raw=jpeg.encode({width:13,height:19,data},92).data;
    const exif=Buffer.from('ffe1002245786966000049492a0008000000010012010300010000000600000000000000','hex');
    fs.writeFileSync('/tmp/rotated.jpg',Buffer.concat([raw.subarray(0,2),exif,raw.subarray(2)]));
    const tool=new ExifTool();
    const tags=await tool.read('/tmp/rotated.jpg');
    assert.equal(tags.Orientation,6);
    assert.equal(tags.MIMEType,'image/jpeg');
    assert.equal((await tool.read(path)).ImageHeight,19);
    await tool.end();
    await assert.rejects(tool.read(path),/ended/);
  `,
    /webp_enc.*\.wasm$/,
  );
});
