import { join } from 'node:path';
import test from 'node:test';

import { checkWorker } from './worker-build.mjs';

test('the native tree-sitter entry and a linked JSON grammar parse and query syntax synchronously', async (t) => {
  await checkWorker(
    t,
    `
    import Parser from 'tree-sitter';
    import json from 'tree-sitter-json';
  `,
    `
    const parser=new Parser();
    assert.equal(parser.setLanguage(json),parser);
    assert.equal(parser.getLanguage(),json);
    assert.equal(json.name,'json');
    assert.ok(Array.isArray(json.nodeTypeInfo));
    const query=new Parser.Query(json,'(pair key: (string) @key)');
    const tree=parser.parse('{"id":1,"items":[true,false]}');
    assert.equal(tree.rootNode.firstNamedChild.type,'object');
    assert.deepEqual(query.captures(tree.rootNode).map(c=>c.node.text),['"id"','"items"']);
    const broken=parser.parse('{"invalid":');
    assert.equal(broken.rootNode.hasError,true);
    assert.throws(()=>parser.setLanguage({}),/grammar/);
    broken.delete();
    tree.delete();
    query.delete();
    parser.delete();
  `,
    /tree-sitter-json.*\.wasm$/,
    {},
    join(import.meta.dirname, 'fixtures/syntax'),
  );
});

test('ast-grep registers five grammars before parsing and matching source', async (t) => {
  await checkWorker(
    t,
    `
    import {Lang,parse,parseAsync,tsx} from '@ast-grep/napi';
  `,
    `
    const file=parse(Lang.JavaScript,'const size = 9; const total = size * 9;');
    const first=file.root().find('const $NAME = 9');
    assert.equal(first.getMatch('NAME').text(),'size');
    assert.equal(first.kind(),'lexical_declaration');
    const second=await parseAsync(Lang.TypeScript,'interface Car { speed: number }');
    assert.equal(second.root().find('interface $NAME { $$$P }').getMatch('NAME').text(),'Car');
    assert.equal(tsx.parse('const a=<span/>').root().kind(),'program');
    assert.equal(parse(Lang.Html,'<h1>Title</h1>').root().kind(),'document');
    assert.equal(parse(Lang.Css,'p {width:1px}').root().kind(),'stylesheet');
  `,
    /wasm_bg.*\.wasm$/,
  );
});

test('format applies shared options and reports syntax and unsupported option errors', async (t) => {
  await checkWorker(
    t,
    `
    import {format,defineConfig} from 'oxfmt';
  `,
    `
    const opts=defineConfig({singleQuote:true, semi:false,insertFinalNewline:false});
    const a=await format('test.ts','const name:string="work";',opts);
    assert.deepEqual(a.errors,[]);
    assert.equal(a.code,"const name: string = 'work'");
    assert.match((await format('app.css','body{color:red}')).code,/color: red;/);
    assert.equal((await format('sample.js','const a=')).errors[0].severity,'Error');
    assert.match((await format('app.js','let n=1',{sortImports:true})).errors[0].message,/sortImports/);
  `,
  );
});

test('libmagic examines file contents in memory and reports filesystem errors', async (t) => {
  await checkWorker(
    t,
    `
    import fs from 'node:fs';
    import {promisify} from 'node:util';
    import magic from 'mmmagic';
  `,
    `
    const api=new magic.Magic(magic.MAGIC_MIME_TYPE);
    const file=promisify(api.detectFile.bind(api));
    const detect=promisify(api.detect.bind(api));
    fs.writeFileSync('/tmp/image.png','Hello from a Worker.\\n');
    assert.equal(await file('/tmp/image.png'),'text/plain');
    assert.equal(await detect(Buffer.from('%PDF-1.7\\n%%EOF')),'application/pdf');
    await assert.rejects(file('/tmp/missing'),{code:'ENOENT'});
    const generic=new magic.Magic();
    assert.match(await promisify(generic.detect.bind(generic))(Buffer.from('{"hello":"world"}')),/JSON/i);
  `,
    /magic.*\.wasm$/,
  );
});
