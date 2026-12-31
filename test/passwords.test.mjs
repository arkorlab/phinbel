import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test from 'node:test';

import { build } from './worker-build.mjs';
import { request } from './workerd.mjs';

const require = createRequire(import.meta.url);
const bcrypt = require('../dist/adapters/bcrypt.cjs');
const argon = require('../dist/adapters/argon2.cjs');

// Fixed salt and inexpensive settings only for reproducible compatibility
// vectors from the native packages. The adapters retain production defaults.
const salt = '$2b$04$IgmoIgmoIgmoIgmoIgmoIe';
test('bcrypt preserves arbitrary bytes, embedded zeros and byte-based truncation', async () => {
  const cases = [
    ['雪山', 'dPZrOGa2nzF/FYovsK/pmqPLkDdS8Bq'],
    [Buffer.from([0, 1, 255, 130]), 'zToczBw6OBibG1Zor.fyLxhMup2JTV2'],
    [Buffer.from([97, 0, 1, 255, 130]), '5Z/odJtbt4QLkS/UH/fP1pCiZH/JRdu'],
    ['a'.repeat(72) + 'b', 'SlhKGb6PjYtb98r.F3UtGWDLoTWgSTu'],
    ['😀'.repeat(20), 'U6fDIrFH0EWhF9nyXWOqApPfCON5tLG'],
  ];
  for (const [input, suffix] of cases) {
    const expected = salt + suffix;
    assert.equal(bcrypt.hashSync(input, 4, Buffer.alloc(16, 42)), expected);
    assert.equal(await bcrypt.hash(input, undefined, salt), expected);
    assert.equal(bcrypt.compare_sync(input, expected), true);
    assert.equal(await bcrypt.verify(input, expected.replace('$04$', '$+4$')), true);
    assert.equal(await bcrypt.verify('different', expected), false);
    assert.throws(() => bcrypt.parseOptions(expected.slice(0, -1) + '/'), RangeError);
  }
  assert.equal(bcrypt.verifySync('x', 'invalid'), false);
  assert.throws(() => bcrypt.hashSync('雪'.repeat(25), 4, undefined, '2b', true), RangeError);
});

test('both Argon2 versions preserve algorithms, parameters and secret bytes', async () => {
  const suffixes = [
    'nqz2oRlHoZiLV7C7s2cBriUommr5pFZ5',
    '5CKApLMauAb9t6W80XHgWEqleEu+MYUe',
    '7wcN34C0TI8PylaQ0EW8cd2oUWbdnIrN',
    'fbwWGxZRjRHSVGlrkDt9JopKNvy2tRcC',
    'bTfrvOPysOYsgDsLEYwQIKUlln1tytKv',
    'X1Cf14DraBaCCayO4/py0uvqtrdIATis',
  ];
  for (const algorithm of [0, 1, 2])
    for (const version of [0, 1]) {
      const options = {
        memoryCost: 64,
        timeCost: 2,
        parallelism: 2,
        outputLen: 24,
        algorithm,
        version,
      };
      const params = { ...options, salt: Buffer.alloc(16, 42), secret: Buffer.from('key') };
      const expected =
        '$argon2' +
        ['d', 'i', 'id'][algorithm] +
        '$v=' +
        (version ? 19 : 16) +
        '$m=64,t=2,p=2$KioqKioqKioqKioqKioqKg$' +
        suffixes[algorithm * 2 + version];
      assert.equal(argon.hashSync('雪山', params), expected);
      assert.deepEqual(argon.parseOptions(expected), { ...options, saltLen: 16 });
      assert.equal(await argon.verify(expected, '雪山', params), true);
      assert.equal(argon.verifySync(expected, '雪山'), false);
    }
  await assert.rejects(argon.hash('x', null, AbortSignal.abort()), { name: 'AbortError' });
});

test('the published wrappers, callback and Promise APIs verify known native results on workerd', async (t) => {
  const { code } = await build(
    t,
    `
    import bcrypt from 'bcrypt';
    import * as rs from '@node-rs/bcrypt';
    import argon from 'argon2';
    import * as rust from '@node-rs/argon2';
    export default {async fetch(){
      const salt=Buffer.alloc(16,42);
      const digest=await new Promise((resolve,reject)=>bcrypt.hash('雪山','${salt}',(e,h)=>e?reject(e):resolve(h)));
      if(digest!==rs.hashSync('雪山',{cost:4,salt})||!await rs.verify('雪山',digest)||bcrypt.getRounds(digest)!==4)throw new Error('bcrypt');
      if(bcrypt.compareSync('wrong',digest))throw new Error('mismatch');
      const opts={salt,timeCost:2,memoryCost:64,parallelism:2,secret:Buffer.from('key')};
      const text=await argon.hash('雪山',{...opts,hashLength:24,associatedData:Buffer.from('data')});
      if(text!=='$argon2id$v=19$m=64,t=2,p=2,data=ZGF0YQ$KioqKioqKioqKioqKioqKg$jlFqy8w8rxuBgY7LoR8awdDYJHni26Ne')throw new Error('PHC');
      if(!await argon.verify(text,'雪山',opts))throw new Error('argon2');
      if(!await argon.verify(await rust.hash('雪山',opts),'雪山',opts))throw new Error('interop');
      return new Response('ok');
    }}`,
  );
  assert.deepEqual(await request(code, [], '2026-12-17'), { status: 200, body: 'ok' });
});
