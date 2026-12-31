import assert from 'node:assert/strict';
import { join } from 'node:path';
import test from 'node:test';

import { build } from 'esbuild';
import phinbel from 'phinbel/esbuild';

import { checkWorker } from './worker-build.mjs';
import { request } from './workerd.mjs';

const fixture = join(import.meta.dirname, 'fixtures/rendering');

for (const name of ['sass', 'sass-embedded']) {
  test(name + ' compiles SCSS from strings and the request filesystem', async (t) => {
    await checkWorker(
      t,
      `
      import * as sass from '%n%';
      import fs from 'node:fs';
    `.replace('%n%', name),
      `
      const source='$gap: 4px; .card { margin: $gap * 2; }';
      const sync=sass.compileString(source);
      assert.match(sync.css,/margin: 8px/);
      const result=await sass.compileStringAsync(source,{style:'compressed'});
      assert.equal(result.css,'.card{margin:8px}');
      fs.writeFileSync('/tmp/_colors.scss','$primary: red;');
      fs.writeFileSync('/tmp/app.scss','@use "colors"; .button {color: colors.$primary}');
      assert.match(sass.compile('/tmp/app.scss').css,/color: red/);
      assert.throws(()=>sass.compileString('.item { color: $missing; }'),/Undefined variable/);
    `,
      undefined,
      {},
      fixture,
    );
  });
}

test('Vue 2 server renderer serializes component data without top-level randomness', async (t) => {
  await checkWorker(
    t,
    `
    import Vue from 'vue';
    import {createRenderer} from 'vue-server-renderer';
  `,
    `
    const app=new Vue({render:h=>h('p','<test>')});
    const html=await createRenderer().renderToString(app);
    assert.match(html,/&lt;test&gt;/);
  `,
    undefined,
    {},
    fixture,
  );
});

test('Vue 3 compiles trusted SSR templates with loops, dynamic attributes and escaped text', async (t) => {
  await checkWorker(
    t,
    `
    import {createSSRApp} from 'vue';
    import {renderToString} from 'vue/server-renderer';
  `,
    `
    const app=createSSRApp({
      template:'<ul><li v-for="item in rows" :id="item.id">{{item.title}}</li></ul>',
      data:()=>({rows:[{id:'a',title:'<first>'},{id:'b',title:'last'}]})
    });
    const html=await renderToString(app);
    assert.ok(html.includes('<li id="a">&lt;first&gt;</li>'));
    assert.ok(html.includes('<li id="b">last</li>'));
  `,
  );
});

test('Vue server rendering follows the production and development branches of the Node entry', async () => {
  for (const mode of ['production', 'development']) {
    const { outputFiles, metafile } = await build({
      stdin: {
        resolveDir: import.meta.dirname,
        contents: `
          import {createSSRApp} from 'vue';
          import {renderToString} from '@vue/server-renderer';
          export default {async fetch(){
            const app=createSSRApp({template:'<main>{{label}}</main>',data:()=>({label:'a & b'})});
            return new Response(await renderToString(app));
          }};
        `,
      },
      bundle: true,
      format: 'esm',
      target: 'es2022',
      platform: 'browser',
      conditions: ['workerd', 'worker', 'module'],
      define: { 'process.env.NODE_ENV': JSON.stringify(mode) },
      write: false,
      metafile: true,
      external: ['node:*'],
      plugins: [phinbel({ nodeCompat: true, mode: 'strict' })],
    });
    const inputs = Object.keys(metafile.inputs);
    const renderer =
      mode === 'production' ? 'server-renderer.cjs.prod.js' : 'server-renderer.cjs.js';
    assert.ok(inputs.some((path) => path.endsWith('/@vue/server-renderer/index.js')));
    assert.ok(
      inputs.some((path) => path.endsWith('/@vue/server-renderer/dist/' + renderer)),
      mode,
    );
    assert.deepEqual(await request(outputFiles[0].text, [], '2026-12-17'), {
      status: 200,
      body: '<main>a &amp; b</main>',
    });
  }
});

test('Happy DOM parses and mutates a document without running page code', async (t) => {
  await checkWorker(
    t,
    `
    import {Window} from 'happy-dom';
  `,
    `
    const window=new Window();
    try{
      const doc=window.document;
      doc.body.innerHTML='<ul><li>one</li></ul>';
      const item=doc.createElement('li');
      item.textContent='two';
      doc.querySelector('ul').append(item);
      assert.deepEqual(Array.from(doc.querySelectorAll('li'),n=>n.textContent),['one','two']);
      assert.equal(window.global,window);
      assert.notEqual(window.global,globalThis);
    }finally{window.close();}
  `,
  );
});

test('isomorphic-dompurify uses its published server DOM and sanitizer', async (t) => {
  await checkWorker(
    t,
    `
    import DOMPurify,{sanitize} from 'isomorphic-dompurify';
  `,
    `
    assert.ok(DOMPurify.isSupported);
    const source='<p title="sample"><b>Text</b> <i>here</i></p>';
    assert.equal(DOMPurify.sanitize(source),source);
    assert.equal(sanitize(source,{ALLOWED_TAGS:['b']}),'<b>Text</b> here');
    assert.equal(sanitize('<p>Hello</p><script></script>'),'<p>Hello</p>');
  `,
  );
});
