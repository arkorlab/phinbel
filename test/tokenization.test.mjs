import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import kuromoji from 'kuromoji';

import { checkWorker } from './worker-build.mjs';

test('compact IPADIC tokens match the original kuromoji dictionary field for field', async (t) => {
  const dicPath = join(dirname(fileURLToPath(import.meta.resolve('kuromoji'))), '../dict');
  const reference = await new Promise((ok, fail) =>
    kuromoji.builder({ dicPath }).build((e, v) => (e ? fail(e) : ok(v))),
  );
  const sentences = [
    '今日は晴れです。',
    '東京へ行く',
    'すもももももももものうち',
    '東京都千代田区丸の内一丁目',
    '吾輩は猫である。名前はまだ無い。',
    '京都に行きたい！',
    'パソコンとケータイ',
    'クラウドで動作しますか？',
    '食べさせられなかった',
    'カタカナ、ひらがな、漢字。',
    'Ｗｏｒｋｅｒｓ 2026年12月',
    '予約受付は10:30〜です。',
    '今日は🍣と🍵。',
    'いろはにほへと',
    'a1b2 / 3.5',
    '',
  ];
  const expected = sentences.map((text) => [text, reference.tokenize(text)]);
  await checkWorker(
    t,
    `
    import kuromoji from 'kuromoji';
    import {getTokenizer,tokenize} from 'kuromojin';
    import Kuroshiro from 'kuroshiro';
    import Analyzer from 'kuroshiro-analyzer-kuromoji';
  `,
    `
    const tokenizer=await new Promise((ok,fail)=>kuromoji.builder({dicPath:'node_modules/kuromoji/dict'}).build((e,v)=>e?fail(e):ok(v)));
    const compact=await getTokenizer();
    for(const [text,tokens] of %expected%){
      assert.deepEqual(tokenizer.tokenize(text),tokens,text);
      assert.deepEqual(compact.tokenize(text),tokens,text);
    }
    const input='東京へ行く';
    const first=await tokenize(input);
    first[0].surface_form='changed';
    assert.equal((await tokenize(input))[0].surface_form,'東京');
    await assert.rejects(getTokenizer({dicPath:'/tmp/absent.dict'}),/no such file|not found|ENOENT/i);
    const kana=new (Kuroshiro.default??Kuroshiro)();
    await kana.init(new (Analyzer.default??Analyzer)());
    assert.equal(await kana.convert('日本語',{to:'hiragana'}),'にほんご');
  `.replace('%expected%', () => JSON.stringify(expected)),
  );
});

test('Lindera character filters retain the native UTF-8 offset semantics', async (t) => {
  await checkWorker(
    t,
    `
    import {CharacterFilter} from 'lindera';
  `,
    `
    const normalize=new CharacterFilter('unicode_normalize',{kind:'nfkc'});
    const result=normalize.apply('a㍿ｶﾞＭin');
    assert.equal(result.text,'a株式会社ガMin');
    const bytes=Array.from({length:21},(_,i)=>i);
    const expected=[0,1,1,2,2,2,2,3,3,3,3,4,4,4,6,8,10,13,14,15,15];
    assert.deepEqual(bytes.map(result.correctStartOffset),expected);
    assert.deepEqual(bytes.map(result.correctEndOffset),expected);
    const mapping=new CharacterFilter('mapping',{mapping:{X:'',ab:'yz',a:'aa'}}).apply('XabX');
    assert.equal(mapping.text,'yz');
    assert.deepEqual([0,1,2].map(mapping.correctStartOffset),[1,2,4]);
    assert.deepEqual([0,1,2].map(mapping.correctEndOffset),[0,2,3]);
    assert.throws(()=>new CharacterFilter('unicode_normalize',{kind:'bad'}),/normalization/);
  `,
  );
});

test('Hugging Face tokenizer.json encodes and decodes IDs, including padded batches and byte buffers', async (t) => {
  await checkWorker(
    t,
    `
    import {Tokenizer,Encoding} from 'tokenizers';
    import {writeFileSync} from 'node:fs';
  `,
    `
    const model={
      version:'1.0',truncation:null,padding:null,added_tokens:[],normalizer:null,
      pre_tokenizer:{type:'Whitespace'},post_processor:null,
      decoder:{type:'WordPiece',prefix:'##',cleanup:true},
      model:{type:'WordPiece',unk_token:'[UNK]',continuing_subword_prefix:'##',
        max_input_chars_per_word:100,vocab:{'[UNK]':0,the:1,cat:2,'##s':3,run:4}}
    };
    const json=JSON.stringify(model);
    const tokenizer=Tokenizer.fromJson(json);
    const input='the cats run';
    const encoded=tokenizer.encode(input);
    assert.ok(encoded instanceof Encoding);
    assert.deepEqual(encoded.ids,new Uint32Array([1,2,3,4]));
    assert.equal(tokenizer.decode(encoded.ids),input);
    assert.deepEqual(tokenizer.decodeTokens(encoded.ids),['the','cat','##s','run']);
    assert.deepEqual(tokenizer.tokenize('unseen'),['[UNK]']);
    const bytes=new TextEncoder().encode(input);
    assert.throws(()=>tokenizer.encodeBytesInto(bytes,new Uint32Array(3)),/buffer/);
    const buffer=new Uint32Array(6);
    assert.equal(tokenizer.encodeBytesInto(bytes,buffer),4);
    assert.deepEqual(buffer.slice(0,4),encoded.ids);
    writeFileSync('/tmp/tokenizer.json',json);
    const other=Tokenizer.fromFile('/tmp/tokenizer.json');
    const batch=other.encodeBatch(['cat',input],{padding:{direction:'left',padId:8}});
    assert.deepEqual(Array.from(batch[0].ids),[8,8,8,2]);
    assert.deepEqual(Array.from(batch[0].attentionMask),[0,0,0,1]);
    assert.deepEqual(Array.from(batch[1].typeIds),[0,0,0,0]);
    assert.deepEqual(Array.from(other.encode(input,{truncation:{maxLength:2}}).ids),[1,2]);
  `,
  );
});
