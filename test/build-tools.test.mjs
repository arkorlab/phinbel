import test from 'node:test';

import { checkWorker } from './worker-build.mjs';

test('Jest Babel transforms can hoist mocks, instrument code and key caches without runtime resolution', async (t) => {
  await checkWorker(
    t,
    `
    import jest from 'babel-jest';
  `,
    `
    const transformer=jest.createTransformer({configFile:false,babelrc:false});
    const opts={config:{cwd:'/tmp',rootDir:'/tmp',globals:{},transform:[]},configString:'{}',cacheFS:new Map(),instrument:false,transformerConfig:{},supportsStaticESM:false};
    const file='/tmp/transform.js';
    const source='const lib=require("app");jest.mock("app");console.log(lib);';
    const {code,map}=transformer.process(source,file,opts);
    assert.ok(code.indexOf('.mock(')>=0);
    assert.ok(code.indexOf('.mock(')<code.indexOf('require("app")'));
    assert.ok(map.sources.includes('transform.js'));
    const altered=await transformer.processAsync('const n=20+22;', file,{...opts,instrument:true});
    assert.match(altered.code,/__coverage__/);
    const key=transformer.getCacheKey(source,file,opts);
    assert.equal(key,await transformer.getCacheKeyAsync(source,file,opts));
    assert.notEqual(key,transformer.getCacheKey(source+';',file,opts));
  `,
  );
});

test('Marko links the installed translator and compiles template expressions', async (t) => {
  await checkWorker(
    t,
    `
    import {compileSync,compile} from '@marko/compiler';
  `,
    `
    const input='<p>Hello $'+'{input.name}</p>';
    const opts={output:'html',writeVersionComment:false};
    const result=compileSync(input,'/tmp/input.marko',opts);
    assert.match(result.code,/Hello/);
    assert.match(result.code,/name/);
    const next=await compile('<button>Save</button>','/tmp/next.marko',opts);
    assert.ok(next.code.includes('Save')&&!next.code.includes('Hello'));
    assert.throws(()=>compileSync('<div></span>','/tmp/broken.marko',opts));
  `,
  );
});

test('pbjs reads relative imports and supports built-in JSON and static-module targets', async (t) => {
  await checkWorker(
    t,
    `
    import fs from 'node:fs';
    import pbjs from 'protobufjs-cli/pbjs.js';
    import {promisify} from 'node:util';
  `,
    `
    const main=promisify(pbjs.main);
    fs.writeFileSync('/tmp/item.proto','syntax="proto3"; package example; message Item { string name=1; }');
    const file='/tmp/basket.proto';
    fs.writeFileSync(file,'syntax="proto3"; import "item.proto"; package example; message Basket { repeated Item items=2; }');
    const text=await main(['--target','json',file]);
    const types=JSON.parse(text).nested.example.nested;
    assert.equal(types.Item.fields.name.type,'string');
    assert.equal(types.Basket.fields.items.id,2);
    const js=await main(['--target','static-module','--wrap','commonjs',file]);
    assert.ok(js.includes('module.exports')&&js.includes('Basket.encode')&&js.includes('Item.decode'));
    await assert.rejects(main(['--target','json','/tmp/absent.proto']));
  `,
  );
});

test('nice exposes only the priority reported by workerd and rejects changes', async (t) => {
  await checkWorker(
    t,
    `
    import {getCurrentProcessPriority,nice} from '@napi-rs/nice';
    import {getPriority} from 'node:os';
  `,
    `
    assert.equal(getCurrentProcessPriority(),getPriority());
    assert.equal(nice(0),getPriority());
    assert.throws(()=>nice(1),/priority/);
  `,
  );
});
