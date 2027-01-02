import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';

import { createResolver } from 'phinbel';

import { build } from './worker-build.mjs';
import { requests } from './workerd.mjs';

test('only track file descriptors for direct consumers of the verified fs-ext entry', async (t) => {
  const root = await mkdtemp(join(import.meta.dirname, 'worker-flock-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const file = join(root, 'consumer.ts');
  const resolver = createResolver({ nodeCompat: true });
  await writeFile(
    file,
    "import fs from 'node:fs'; import type ext from 'fs-ext'; const text='fs-ext';",
  );
  assert.match(resolver.resolve('node:fs', file), /native-fs\.js$/);
  await writeFile(
    file,
    "import fs from 'node:fs'; function local(require: any) { return require('fs-ext') }",
  );
  assert.match(resolver.resolve('node:fs', file), /native-fs\.js$/);
  await writeFile(
    file,
    "import fs from 'node:fs'; declare function require(name: string): unknown; const ext = require('fs-ext');",
  );
  assert.match(resolver.resolve('node:fs', file), /native-locked-fs\.js$/);
  await writeFile(file, "import fs from 'node:fs'; import ext from 'fs-ext';");
  assert.match(resolver.resolve('node:fs', file), /native-locked-fs\.js$/);
  assert.match(
    resolver.resolve('fs/promises', file, null, 'require'),
    /native-locked-fs-promises\.cjs$/,
  );
  assert.equal(resolver.resolve('fs', file, '/shim.js'), undefined);
  for (const config of [{ nodeCompat: false }, { registry: false }, { exclude: ['node:fs'] }]) {
    assert.equal(createResolver(config).resolve('node:fs', file), undefined);
  }
  for (const config of [{ exclude: ['fs-ext'] }, { overrides: { 'fs-ext': './shim.cjs' } }]) {
    assert.match(createResolver(config).resolve('node:fs', file), /native-fs\.js$/);
  }
  const dir = join(root, 'other', 'node_modules', 'fs-ext');
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, 'fs-ext.js'), '');
  await writeFile(
    join(dir, 'package.json'),
    JSON.stringify({ name: 'fs-ext', main: 'fs-ext.js', version: '2.1.2' }),
  );
  const nested = join(root, 'other', 'consumer.cjs');
  await writeFile(nested, "const fs=require('fs');const ext=require('fs-ext');");
  assert.match(resolver.resolve('fs', nested), /native-fs\.js$/);
});

test('flock waits, closes and releases per path and request without patching the host', async (t) => {
  const { code, modules } = await build(
    t,
    `
    import assert from 'node:assert/strict';
    import fs,{openSync,closeSync} from 'node:fs';
    import promises, {open, mkstemp} from 'node:fs/promises';
    import {promisify} from 'node:util';
    import ext from 'fs-ext';
    const flock=promisify(ext.flock);
    export default {async fetch() {
      assert.equal(fs.promises, promises);
      assert.equal(fs.promises.mkstemp, mkstemp);
      const tmp=await mkstemp('/tmp/lock-');
      await tmp.handle.close();
      fs.unlinkSync(tmp.path);
      const path='/tmp/lock.txt';
      const a=openSync(path,'w+');
      const b=await promisify(fs.open)(path,'r');
      const c=await open(path,'r+');
      await c.writeFile('first\\nsecond');
      const lines=[];
      for await (const line of c.readLines({start:0,autoClose:false})) lines.push(line);
      assert.deepEqual(lines,['first','second']);
      const other=fs.openSync('/tmp/independent.txt','w');
      assert.notEqual(fs.openSync,process.getBuiltinModule('fs').openSync);
      ext.flockSync(a,'sh');
      ext.flockSync(b,ext.constants.LOCK_SH);
      ext.flockSync(other,'exnb');
      assert.throws(()=>ext.flockSync(c.fd,'ex'),{code:'EAGAIN'});
      await assert.rejects(flock(c.fd,'exnb'),{code:'EAGAIN'});
      let granted=false;
      const waiting=flock(c.fd,'ex').then(()=>{granted=true;});
      closeSync(a);
      await new Promise(r=>setTimeout(r,5));
      assert.equal(granted,false);
      ext.flockSync(b,'un');
      await waiting;
      assert.equal(granted,true);
      assert.throws(()=>ext.flockSync(b,'shnb'),{code:'EAGAIN'});
      await c.close();
      await flock(b,'ex');
      assert.throws(()=>ext.seekSync(b,0,0),{code:'ENOTSUP'});
      await promisify(fs.close)(b);
      fs.closeSync(other);
      assert.throws(()=>ext.flockSync(b,'ex'));
      return new Response('ok');
    }};
  `,
  );
  for (const result of await requests(code, [], '2026-12-17', modules, 2, true))
    assert.deepEqual(result, { status: 200, body: 'ok' });
});
