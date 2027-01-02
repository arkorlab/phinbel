import test from 'node:test';

import { checkWorker } from './worker-build.mjs';

test('RE2 matches Unicode, rejects unsupported syntax, and advances on empty matches', (t) =>
  checkWorker(
    t,
    "import RE2 from 're2';",
    `
    const pattern=RE2('今日','g');
    assert.deepEqual([...pattern.matchAll('今日、今日')].map(m=>m.index),[0,3]);
    assert.equal(new RE2('abc').test(Buffer.from('abc')),true);
    assert.throws(()=>new RE2('a(?=b)'));
    assert.throws(()=>new RE2('.','gg'));
    assert.equal([...'🤖a'.matchAll(new RE2('','g'))].length,3);
    assert.deepEqual('🤖ab'.split(RE2('')),['🤖','a','b']);
    assert.equal('🤖ab'.search(RE2('a')),2);
    assert.equal('🤖a'.replace(RE2('','g'),'-'),'-🤖-a-');
    assert.deepEqual('🤖a'.match(RE2('.','g')),['🤖','a']);
  `,
    /^re2-/,
  ));

test('SWC handles TypeScript and the Jest transformer in the same bundle', (t) =>
  checkWorker(
    t,
    "import {transformSync} from '@swc/core'; import jest from '@swc/jest';",
    `
    const source='export const answer: number=7*6;';
    const jsc={parser:{syntax:'typescript'}};
    const {code}=transformSync(source,{jsc});
    assert.match(code,/answer/);
    assert.doesNotMatch(code,/: number/);
    assert.throws(()=>transformSync('const ;',{jsc}));
    const t=jest.createTransformer({swcrc:false,configFile:false,jsc});
    const emitted=t.process(source,'/tmp/sample.ts',{config:{rootDir:'/tmp',cwd:'/tmp'},supportsStaticESM:false});
    assert.match(emitted.code,/exports/);
    assert.doesNotMatch(emitted.code,/: number/);
  `,
    /^wasm_bg-/,
  ));

test('Rollup and its Wasm parser agree on offsets and syntax errors', (t) =>
  checkWorker(
    t,
    "import {parseAst,parseAstAsync} from 'rollup/parseAst';",
    `
    const source='export const example = 12';
    const tree=parseAst(source);
    assert.equal(tree.body[0].type,'ExportNamedDeclaration');
    assert.equal(tree.body[0].declaration.declarations[0].init.value,12);
    assert.deepEqual(await parseAstAsync(source),tree);
    assert.throws(()=>parseAst('}'));
  `,
    /^bindings_wasm_bg-/,
  ));

test('BPE token IDs round-trip non-ASCII text and preserve array APIs', (t) =>
  checkWorker(
    t,
    "import tokenizer from 'tiktoken-node';",
    `
    const api=tokenizer.getEncoding('gpt2');
    assert.deepEqual(api.encode('hello world'),[31373,995]);
    const words=['','UTF-8 わたし','👍🏼'];
    assert.deepEqual(api.encodeBatch(words).map(ids=>api.decode(ids)),words);
    assert.throws(()=>api.decode([-1]));
  `,
    /^tiktoken_bg-/,
  ));

test('Lightning CSS produces buffers, source maps and syntax errors', (t) =>
  checkWorker(
    t,
    "import {transform,transformStyleAttribute} from 'lightningcss';",
    `
    const options={filename:'style.css',sourceMap:true,minify:true};
    const {code,map}=transform({...options,code:Buffer.from('.a { color: #ff0000 }')});
    assert.ok(Buffer.isBuffer(code)&&Buffer.isBuffer(map));
    assert.equal(code.toString(),'.a{color:red}');
    assert.deepEqual(JSON.parse(map).sources,['style.css']);
    const style=transformStyleAttribute({minify:true,code:Buffer.from('margin: 0px 0px')});
    assert.ok(Buffer.isBuffer(style.code));
    assert.throws(()=>transform({...options,code:Buffer.from('.a{color: ; } . {')}));
  `,
    /lightningcss/,
  ));

test('CSS Inline applies selector specificity without network access', (t) =>
  checkWorker(
    t,
    "import {inline} from '@css-inline/css-inline';",
    `
    const source='<style>p{color:red}.active{color:blue}</style><p class="active">message</p>';
    assert.match(inline(source),/style="[^"]*color:\\s*blue/);
  `,
    /^index_bg-/,
  ));

test('Tailwind scans new candidates, exclusions and duplicates and compiles CSS', (t) =>
  checkWorker(
    t,
    "import fs from 'node:fs'; import {Scanner} from '@tailwindcss/oxide'; import {compile} from '@tailwindcss/node';",
    `
    fs.mkdirSync('/tmp/app');
    fs.writeFileSync('/tmp/app/page.html','<main class="flex p-2 md:p-4">');
    fs.writeFileSync('/tmp/app/ignore.html','<main class="hidden">');
    const scanner=new Scanner({sources:[
      {base:'/tmp/app',pattern:'**/*.html',negated:false},
      {base:'/tmp/app',pattern:'ignore.html',negated:true},
    ]});
    const candidates=scanner.scan();
    assert.ok(candidates.includes('md:p-4'));
    assert.ok(!candidates.includes('hidden'));
    assert.deepEqual(scanner.files,['/tmp/app/page.html']);
    const input={content:'flex block flex',extension:'html'};
    assert.deepEqual(scanner.scanFiles([input]),['block']);
    assert.deepEqual(scanner.scanFiles([input]),[]);
    assert.deepEqual(scanner.getCandidatesWithPositions(input).map(t=>t.position),[0,5,11]);
    const css=await compile('@tailwind utilities;',{base:'/tmp/app',onDependency(){}});
    assert.match(css.build(candidates),/display: flex/);
  `,
    /oxide_wasm_bg-/,
  ));
