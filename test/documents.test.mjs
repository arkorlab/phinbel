import test from 'node:test';

import { checkWorker } from './worker-build.mjs';

test('workbook generation preserves strings, styles and nested invocations', async (t) => {
  await checkWorker(
    t,
    `
      import Zip from 'jszip';
      import excel from 'excel-export';
      import json from 'json2xls';
      import styled from 'node-excel-export';
    `,
    `
      const read = (archive, path) => archive.file('xl/' + path + '.xml').async('string');
      assert.equal(globalThis.JSZip, undefined);
      assert.equal(Date.prototype.oaDate, undefined);
      const small = {cols:[{caption:'Inner', type:'string'}], rows:[['Nested']]};
      let other;
      const bytes = excel.execute({
        name:'Prices',
        cols:[{caption:'Total',type:'number',beforeCellWrite(row, value) {
          other=excel.execute(small);
          return value*2;
        }},{caption:'Name',type:'string'}],
        rows:[[37,'A&B']]
      });
      const book=await Zip.loadAsync(Buffer.from(bytes,'binary'));
      assert.match(await read(book,'worksheets/Prices'), />74</);
      const shared=await read(book,'sharedStrings');
      assert.match(shared,/A&amp;B/);
      assert.match(shared,/Total/);
      assert.doesNotMatch(shared,/Nested/);
      const nested=await Zip.loadAsync(Buffer.from(other,'binary'));
      assert.match(await read(nested,'sharedStrings'),/Nested/);
      const data=await Zip.loadAsync(Buffer.from(json([{name:'east', count:81}]),'binary'));
      assert.match(await read(data,'sharedStrings'),/east/);
      assert.match(await read(data,'worksheets/sheet'),/>81</);
      const output=styled.buildExport([{
        name:'Stock',
        specification:{n:{displayName:'Items',width:60,cellStyle:{font:{bold:true,color:{rgb:'FF1234AA'}}}}},
        data:[{n:47}]
      }]);
      const result=await Zip.loadAsync(output);
      assert.match(await read(result,'worksheets/sheet1'),/>47</);
      assert.match(await read(result,'styles'),/FF1234AA/);
    `,
  );
});

test('officegen streams readable paragraphs and formatting', async (t) => {
  await checkWorker(
    t,
    `
    import officegen from 'officegen';
    import {PassThrough} from 'node:stream';
    import Zip from 'jszip';
  `,
    `
    const doc=officegen('docx');
    doc.createP().addText('North & South',{bold:true});
    const data=await new Promise((resolve,reject)=>{
      const out=new PassThrough(), chunks=[];
      out.on('data',bytes=>chunks.push(bytes)).on('error',reject).on('end',()=>resolve(Buffer.concat(chunks)));
      doc.on('error',reject);
      doc.generate(out);
    });
    const book=await Zip.loadAsync(data);
    const xml=await book.file('word/document.xml').async('string');
    assert.match(xml,/North &amp; South/);
    assert.match(xml,/<w:b[ />]/);
  `,
  );
});

test('parquet reads rows and footer metadata from a Worker file', async (t) => {
  await checkWorker(
    t,
    `
    import fs from 'node:fs';
    import * as parquet from '@dsnp/parquetjs';
  `,
    `
    const path='/tmp/data.parquet';
    const schema=new parquet.ParquetSchema({name:{type:'UTF8'},score:{type:'INT32'}});
    const writer=await parquet.ParquetWriter.openFile(schema,path);
    await writer.appendRow({name:'Alice',score:59});
    await writer.appendRow({name:'Bob',score:64});
    await writer.close();
    assert.equal(fs.readFileSync(path).toString('ascii',0,4),'PAR1');
    const reader=await parquet.ParquetReader.openFile(path);
    try {
      const cursor=reader.getCursor();
      assert.equal(Number(reader.getRowCount()),2);
      assert.equal((await cursor.next()).name,'Alice');
      assert.equal((await cursor.next()).score,64);
      assert.equal(await cursor.next(),null);
    } finally {
      await reader.close();
    }
  `,
  );
});

test('Graphviz produces SVGs, uses attributes and reports invalid formats', async (t) => {
  await checkWorker(
    t,
    `
    import Viz from 'viz.js';
    import renderer from 'viz.js/full.render.js';
    import graphviz from 'graphviz';
    import fs from 'node:fs';
  `,
    `
    const graph=graphviz.digraph('Inventory');
    graph.addEdge(graph.addNode('Input'),graph.addNode('Storage'));
    const svg=await new Promise((resolve,reject)=>graph.output({type:'svg',N:{color:'red'}},resolve,
        (_,out,msg)=>reject(Error(msg))));
    assert.ok(Buffer.isBuffer(svg));
    assert.match(String(svg),/stroke="red"/);
    assert.match(String(svg),/Storage/);
    await graph.render('svg','/tmp/out.svg');
    assert.match(fs.readFileSync('/tmp/out.svg','utf8'),/<svg/);
    const error=await new Promise(resolve=>graph.output('not-a-format',()=>resolve(''),(code,out,msg)=>resolve(msg)));
    assert.ok(error);
    const viz=new Viz(renderer);
    const legacy=await viz.renderString('digraph { Inventory -> Warehouse }');
    assert.match(legacy,/Warehouse/);
    await assert.rejects(viz.renderString('digraph { -> }'));
  `,
    /\.wasm$/,
  );
});

test('XML linting reports validation errors, separate from valid documents', async (t) => {
  await checkWorker(
    t,
    `
    import {validateXML} from 'xmllint-wasm';
  `,
    `
    const schema='<xs:schema xmlns:xs="http://www.w3.org/2001/XMLSchema"><xs:element name="amount" type="xs:int"/></xs:schema>';
    const validate=contents=>validateXML({schema,xml:[{fileName:"order.xml",contents}],normalization:'format'});
    const [bad,good]=await Promise.all([validate('<amount>red</amount>'),validate('<amount>15</amount>')]);
    assert.equal(good.valid,true);
    assert.match(good.normalized,/amount>15</);
    assert.equal(bad.valid,false);
    assert.match(bad.errors[0].rawMessage,/red/);
    assert.equal(bad.errors[0].loc.fileName,'order.xml');
    assert.throws(()=>validateXML({xml:{fileName:'-version',contents:'<n/>'}}),/Invalid file name/);
  `,
    /xmllint.*\.wasm$/,
  );
});

test('zstd-codec compresses multi-block data and reads an independent frame', async (t) => {
  await checkWorker(
    t,
    `
    import codec from 'zstd-codec';
    import {zstdCompressSync, zstdDecompressSync} from 'node:zlib';
  `,
    `
    const z=await new Promise(resolve=>codec.ZstdCodec.run(resolve));
    const simple=new z.Simple(), source=Buffer.from('高圧縮 abcdef012345'.repeat(12000));
    const frame=simple.compress(source,4);
    assert.ok(frame.length<source.length);
    assert.deepEqual(zstdDecompressSync(frame),source);
    assert.deepEqual(Buffer.from(simple.decompress(zstdCompressSync(source))),source);
    const streaming=new z.Streaming();
    assert.deepEqual(Buffer.from(streaming.decompress(streaming.compress(source))),source);
  `,
    /module-.*\.wasm$/,
  );
});

test('XML queries respect namespaces and preserve node identity without external resources', async (t) => {
  await checkWorker(
    t,
    `import xml from 'libxmljs2';`,
    `
    const doc=xml.parseXml(Buffer.from('<list> <n item="1">42</n> <n item="2">30</n> </list>'),{noblanks:true});
    assert.equal(doc.root().name(),'list');
    assert.equal(doc.childNodes().length,2);
    assert.equal(doc.get('/list/n'),doc.root().child(0));
    const node=doc.get('//n[@item="2"]');
    assert.equal(node.attr('item').value(),'2');
    node.text('£1 & £2').attr('unit','GBP');
    assert.equal(doc.get('count(n)'),2);
    assert.equal(doc.find('n')[1].text(),'£1 & £2');
    assert.match(doc.toString(),/£1 &amp; £2/);
    assert.equal(doc.get('n/@unit').value(),'GBP');
    const ns=xml.parseXmlString('<invoice xmlns="urn:invoice"><price>17</price></invoice>');
    assert.equal(ns.get('//p:price',{p:'urn:invoice'}).text(),'17');
    assert.equal(ns.get('//xmlns:price','urn:invoice').text(),'17');
    assert.throws(()=>xml.parseXml('<a><b></a>'));
    assert.throws(()=>xml.parseXml('<!DOCTYPE x><x/>'),/unsupported/);
    assert.throws(()=>xml.parseXml('<x/>',{dtdload:true}),/Unsupported/);
  `,
  );
});

test('htmltidy2 repairs HTML fragments, supports streaming, and reports unsupported output', (t) =>
  checkWorker(
    t,
    "import {tidy,createWorker} from 'htmltidy2';",
    `const clean=(markup,options)=>new Promise((resolve,reject)=>
     tidy(markup,options,(error,data)=>error?reject(new Error(error)):resolve(data)));
   const input='<!--hide--><table><tr><td>日本語 &amp; HTML</tr>';
   const body=await clean(input,{hideComments:true,showBodyOnly:true});
   assert.equal(body,'<table><tbody><tr><td>日本語 &amp; HTML</td></tr></tbody></table>');
   const doc=await clean(input,{indent:true,doctype:'html5'});
   assert.ok(doc.toLowerCase().startsWith('<!doctype html>'));
   assert.ok(doc.includes('<!--hide-->'));
   assert.ok(doc.includes('\\n'));
   await assert.rejects(()=>clean(input,{outputXml:true}),/Unsupported/);
   const worker=createWorker({showBodyOnly:true});
   let content='';
   const done=new Promise((resolve,reject)=>worker.on('data',s=>{content+=s}).on('end',resolve).on('error',reject));
   worker.write('<p>one');
   worker.end('<p>two');
   await done;
   assert.equal(content,'<p>one</p><p>two</p>');
  `,
  ));
