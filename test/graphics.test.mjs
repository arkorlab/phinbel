import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

import { build } from './worker-build.mjs';
import { request } from './workerd.mjs';

async function check(t, source, patterns = []) {
  const { code, modules } = await build(t, source);
  const names = Object.keys(modules);
  for (const pattern of patterns)
    assert.ok(
      names.some((name) => pattern.test(name)),
      String(pattern),
    );
  const result = await request(code, [], '2026-12-17', modules);
  assert.deepEqual(result, { status: 200, body: 'ok' });
}

test('CanvasKit starts at 8 MiB and grows its heap for a larger CPU surface', async (t) => {
  await check(
    t,
    `
    import assert from 'node:assert/strict';
    import initialize from '../../dist/adapters/portable/canvas.cjs';
    import wasmModule from '../../dist/adapters/portable/canvas.wasm';
    const kit=initialize({wasmModule});
    export default {fetch(){
      const initial=kit.HEAPU8.byteLength;
      assert.equal(initial,8*1024*1024);
      const canvas=kit.MakeCanvas(1536,1536);
      try {
        const ctx=canvas.getContext('2d');
        ctx.fillStyle='#ffaa00';
        ctx.fillRect(1531,1531,5,5);
        assert.deepEqual([...ctx.getImageData(1532,1532,1,1).data],[255,170,0,255]);
        assert.ok(kit.HEAPU8.byteLength>initial);
        return new Response('ok');
      } finally { canvas.dispose(); }
    }}`,
    [/^canvas-.*\.wasm$/],
  );
});

test('Canvas packages draw, resize and exchange real PNG and JPEG images in a Worker', async (t) => {
  await check(
    t,
    `
    import assert from 'node:assert/strict';
    import {createCanvas,loadImage} from 'canvas';
    import {Canvas,Path2D} from '@napi-rs/canvas';
    import {Canvas as Skia} from 'skia-canvas';
    import {decode} from 'fast-png';
    export default {async fetch(){
      const first=createCanvas(24,16);
      const ctx=first.getContext('2d');
      ctx.translate(1,2);
      assert.equal(ctx.getTransform().e,1);
      ctx.fillStyle='red';
      ctx.fillRect(0,0,12,6);
      assert.deepEqual([...ctx.getImageData(2,3,1,1).data],[255,0,0,255]);
      const image=await loadImage(first.toBuffer('image/png'));
      assert.equal(image.naturalWidth,24);
      first.width=30;
      assert.equal(ctx.canvas.width,30);
      assert.equal(ctx.getTransform().e,0);
      assert.equal(ctx.getImageData(2,3,1,1).data[3],0);
      const next=new Canvas(32,32);
      const second=next.getContext('2d');
      second.drawImage(image,3,4);
      assert.deepEqual([...second.getImageData(5,7,1,1).data],[255,0,0,255]);
      second.fillStyle='#0000ff';
      second.fill(new Path2D('M 18 18 L 30 18 L 30 30 L 18 30 Z'));
      const png=decode(await next.encode('png'));
      const pos=(24*32+24)*4;
      assert.deepEqual([...png.data.slice(pos,pos+4)],[0,0,255,255]);
      const last=new Skia(32,32);
      last.getContext('2d').drawImage(next,0,0);
      assert.equal((await last.toBuffer('jpeg')).readUInt16BE(0),0xffd8);
      assert.deepEqual([...last.getContext('2d').getImageData(23,23,1,1).data],[0,0,255,255]);
      assert.throws(()=>next.toBuffer('image/bogus'));
      assert.throws(()=>createCanvas(1000000,1000000));
      first.dispose();next.dispose();last.dispose();image.dispose();
      return new Response('ok');
    }}`,
    [/^canvas-.*\.wasm$/],
  );
});

test('resvg preserves alpha and scales the image. Invalid SVG and cancellation propagate', async (t) => {
  await check(
    t,
    `
    import assert from 'node:assert/strict';
    import {Resvg,renderAsync} from '@resvg/resvg-js';
    import {decode} from 'fast-png';
    export default {async fetch(){
      const svg='<svg xmlns="http://www.w3.org/2000/svg" width="4" height="4"><rect width="2" height="4" fill="red"/></svg>';
      const doc=new Resvg(svg,{fitTo:{mode:'width',value:8}});
      const image=doc.render();
      const png=image.asPng();
      assert.ok(Buffer.isBuffer(png));
      assert.equal(image.width,8);
      assert.deepEqual([...image.pixels.slice(0,4)],[255,0,0,255]);
      assert.equal(decode(png).data[31],0);
      const asyncImage=await renderAsync(Buffer.from(svg));
      assert.equal(asyncImage.width,4);
      assert.throws(()=>new Resvg('<bad>'));
      const abort=new AbortController();abort.abort();
      await assert.rejects(renderAsync(svg,{},abort.signal));
      return new Response('ok');
    }}`,
    [/index_bg-.*\.wasm$/],
  );
});

test('PDFKit embeds its original sRGB profile with either module registry', async (t) => {
  const profile = await readFile(
    new URL('data/sRGB_IEC61966_2_1.icc', import.meta.resolve('pdfkit')),
  );
  const { code, modules } = await build(
    t,
    `
    import { PDFDocument } from 'pdfkit';
    import { toBytes } from 'pdfkit/output';
    export default { async fetch() {
      const doc = new PDFDocument({ subset: 'PDF/A-2b', compress: false });
      const output = toBytes(doc);
      doc.text('Color profile');
      doc.end();
      return new Response(Buffer.from(await output).toString('base64'));
    }};
  `,
  );
  for (const [date, flags] of [
    ['2025-10-01', ['nodejs_compat']],
    ['2026-12-17', []],
  ]) {
    const { status, body } = await request(code, flags, date, modules);
    assert.equal(status, 200, body.slice(0, 200));
    const pdf = Buffer.from(body, 'base64');
    assert.ok(pdf.includes('/DestOutputProfile'), date);
    assert.ok(pdf.includes(profile), date);
  }
});

test('PDFKit writes standard fonts. PDF.js extracts text and paints into the Worker canvas', async (t) => {
  await check(
    t,
    `
    import assert from 'node:assert/strict';
    import {PDFDocument} from 'pdfkit';
    import {toBytes} from 'pdfkit/output';
    import {getDocument} from 'pdfjs-dist/legacy/build/pdf.mjs';
    export default {async fetch(){
      const doc=new PDFDocument({size:[144,144],margin:0});
      const output=toBytes(doc);
      doc.rect(0,0,32,32).fill('red');
      doc.font('Times-BoldItalic').fillColor('black').text('Hello',20,48);
      doc.font('Courier').text('Worker',20,78);
      doc.end();
      const loading=getDocument({data:new Uint8Array(await output)});
      try{
        const pdf=await loading.promise;
        assert.equal(pdf.numPages,1);
        const page=await pdf.getPage(1);
        const text=await page.getTextContent();
        assert.ok(text.items.some(t=>t.str==='Hello'));
        assert.ok(text.items.some(t=>t.str==='Worker'));
        const viewport=page.getViewport({scale:1});
        const {canvas}=pdf.canvasFactory.create(viewport.width,viewport.height);
        await page.render({viewport,canvas}).promise;
        assert.deepEqual([...canvas.getContext('2d').getImageData(10,10,1,1).data],[255,0,0,255]);
        assert.ok(canvas.getContext('2d').getImageData(18,42,70,55).data.some(v=>v<128));
        assert.equal(typeof globalThis.DOMMatrix,'undefined');
      }finally{await loading.destroy()}
      return new Response('ok');
    }}`,
    [/canvas-/, /openjpeg-/, /qcms_bg-/, /jbig2-/],
  );
});

test('SVG metrics and PDF font registration work without a browser', async (t) => {
  await check(
    t,
    `
    import assert from 'node:assert/strict';
    import {createSVGWindow} from 'svgdom';
    import pdfmake from 'pdfmake';
    export default {async fetch(){
      const w=createSVGWindow();
      const d=w.document;
      const text=d.createElementNS('http://www.w3.org/2000/svg','text');
      d.documentElement.appendChild(text);
      text.textContent='a';const width=text.getBBox().width;
      text.textContent='aaaa';assert.ok(width>0 && text.getBBox().width>3*width);
      pdfmake.addFonts({Helvetica:{normal:'Helvetica',bold:'Helvetica-Bold'}});
      const pdf=await pdfmake.createPdf({content:[{text:'Title',bold:true},'Text'],defaultStyle:{font:'Helvetica'}}).getBuffer();
      assert.equal(new TextDecoder().decode(pdf.slice(0,5)),'%PDF-');
      return new Response('ok');
    }}`,
  );
});
