import test from 'node:test';

import { checkWorker } from './worker-build.mjs';

test('Jieba reuses dictionary data, isolates user terms and searches for subwords', (t) =>
  checkWorker(
    t,
    "import {Jieba,TfIdf} from '@node-rs/jieba';import {dict} from '@node-rs/jieba/dict.js';",
    `
  const sentence='南京市长江大桥';
  const original=Jieba.withDict(dict);
  const another=Jieba.withDict(dict);
  assert.deepEqual(original.cut(sentence),['南京市','长江大桥']);
  assert.deepEqual(another.cutForSearch(sentence),['南京','京市','南京市','长江','大桥','长江大桥']);
  assert.deepEqual(original.tag('今天天气很好').map(x=>x.tag),['i','zg','a']);
  assert.deepEqual(await original.cutAsync('小明硕士毕业于中国科学院计算所',true),['小明','硕士','毕业','于','中国科学院','计算所']);
  const terms=Buffer.from('南京市长江大桥 5000 ns');
  another.loadDict(terms);
  assert.deepEqual(another.cut(sentence),[sentence]);
  assert.deepEqual(original.cut(sentence),['南京市','长江大桥']);
  const api=TfIdf.withDict(Buffer.from('苹果 10\\n香蕉 5\\n'));
  assert.deepEqual(api.extractKeywords(original,'苹果手机香蕉手机苹果',3),[
    {keyword:'苹果',weight:4},{keyword:'手机',weight:2},{keyword:'香蕉',weight:1}
  ]);
  assert.throws(()=>Jieba.withDict(Buffer.from('bad not-a-number')));
  `,
  ));

test('nodejieba reads the published dictionary and files from the request', (t) =>
  checkWorker(
    t,
    "import jieba from 'nodejieba'; import fs from 'node:fs';",
    `
    jieba.load();
    assert.deepEqual(jieba.cut('南京市长江大桥'),['南京市','长江大桥']);
    const path='/tmp/user.txt';
    fs.writeFileSync(path,'南京市长江大桥 10000 ns');
    jieba.load({userDict:path});
    assert.deepEqual(jieba.cut('南京市长江大桥'),['南京市长江大桥']);
    assert.ok(jieba.insertWord('测试关键字','nz'));
    assert.equal(jieba.tag('测试关键字')[0].tag,'nz');
  `,
  ));
