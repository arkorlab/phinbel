import test from 'node:test';

import { checkWorker } from './worker-build.mjs';

test('trusted grammar and query compilers work in an isolate without eval', async (t) => {
  await checkWorker(
    t,
    `
    import jison from 'jison';
    import jora from 'jora';
  `,
    `
    const parser=new jison.Parser({
      lex:{rules:[['[0-9]+',"return 'NUM';"],['[+]','return "PLUS";']]},
      bnf:{expression:[['NUM PLUS NUM','return Number($1)+Number($3);']]},
    });
    assert.equal(parser.parse('47+11'),58);
    assert.throws(()=>parser.parse('bad'));
    const query=jora("a * b - c");
    assert.equal(query({a:3,b:7,c:10}),11);
  `,
  );
});

test('Haml, Haml Coffee and Liquid render parameters under strict mode', async (t) => {
  await checkWorker(
    t,
    `
    import Haml from 'haml';
    import hamlc from 'haml-coffee';
    import liquid from 'liquid-node';
  `,
    `
    assert.match(Haml.render('%p= user',{locals:{user:'Max'}}),/<p>Max<\\/p>/);
    assert.match(hamlc.render('%b= @value',{value:'Grace'}),/<b>Grace<\\/b>/);
    const engine=new liquid.Engine();
    assert.equal(await engine.parseAndRender('Dear {{ user.name }}',{user:{name:'Kim'}}),'Dear Kim');
  `,
  );
});

test('Word conversion and scoped template commands produce actual Office XML', async (t) => {
  await checkWorker(
    t,
    `
    import converter from 'html-docx-js';
    import {createReport} from 'docx-templates';
    import JSZip from 'jszip';
  `,
    `
    const doc=converter.asBlob('<html><body>Worker test</body></html>');
    const zip=await JSZip.loadAsync(doc.arrayBuffer?await doc.arrayBuffer():doc);
    assert.match(await zip.file('word/afchunk.mht').async('text'),/Worker test/);
    const body='word/document.xml';
    const xml=await zip.file(body).async('text');
    assert.match(xml,/w:pgSz/);
    zip.file(body,xml.replace(/<w:body>[\\s\\S]*?<\\/w:body>/,
      '<w:body><w:p><w:r><w:t>+++INS greet(user.name.toUpperCase())+++ / +++INS qty * 2+++</w:t></w:r></w:p></w:body>'));
    const template=await zip.generateAsync({type:'uint8array'});
    const output=await createReport({template,data:{user:{name:'Lin'},qty:9},additionalJsContext:{greet:name=>'Hi & '+name}});
    const result=await JSZip.loadAsync(output);
    const rendered=await result.file(body).async('text');
    assert.match(rendered,/Hi &amp; LIN/);
    assert.match(rendered,/18/);
    assert.doesNotMatch(rendered,/\\+\\+\\+/);
  `,
  );
});

test('PostHTML interpolates locals, conditions and helpers with no implicit Worker globals', async (t) => {
  await checkWorker(
    t,
    `
    import posthtml from 'posthtml';
    import expressions from 'posthtml-expressions';
  `,
    `
    const render=s=>posthtml([expressions({strictMode:true,locals:{id:6,tax:n=>n+1}})]).process(s);
    const doc=await render('<if condition="id > 2"><i>{{ tax(id * 3) }}</i></if>');
    assert.equal(doc.html,'<i>19</i>');
    assert.equal((await render('<p>{{ typeof process }}</p>')).html,'<p>undefined</p>');
    await assert.rejects(render('<span>{{ id.constructor }}</span>'),/Unsupported template property/);
    await assert.rejects(render('<span>{{ new Date() }}</span>'),/Unsupported template expression/);
  `,
  );
});

test('Vanilla Extract binds the same CSS adapter when evaluating styles', async (t) => {
  await checkWorker(
    t,
    `
    import {processVanillaFile} from '@vanilla-extract/integration';
  `,
    `
    let css;
    const output=await processVanillaFile({
      source:'const {setFileScope,endFileScope}=require("@vanilla-extract/css/fileScope");'+
        'setFileScope("theme.css.ts","example");'+
        'exports.box=require("@vanilla-extract/css").style({padding:8});endFileScope();',
      filePath:'/tmp/theme.css.ts',
      serializeVirtualCssPath(value){css=value;return 'import "./theme.css";';}
    });
    assert.equal(css.fileScope.filePath,'theme.css.ts');
    assert.match(css.source,/padding: 8px/);
    assert.match(output,/export var box/);
  `,
  );
});
