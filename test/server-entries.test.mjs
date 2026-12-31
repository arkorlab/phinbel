import assert from 'node:assert/strict';
import test from 'node:test';

import { build } from './worker-build.mjs';
import { request } from './workerd.mjs';

async function check(t, source, names) {
  const { code, findings, modules } = await build(t, source);
  const seen = new Set(findings.filter((f) => f.action === 'replace').map((f) => f.source));
  for (const name of names) assert.ok(seen.has(name), name);
  const result = await request(code, [], '2026-12-17', modules);
  assert.deepEqual(result, { status: 200, body: 'ok' });
}

test('request injection uses actual local Node servers, request bodies and response headers', async (t) => {
  await check(
    t,
    `
    import supertest from 'supertest';
    import inject from 'light-my-request';
    import {createAdaptorServer} from '@hono/node-server';
    import {Hono} from 'hono';
    import {WebSocketServer} from 'ws';
    import websocket from 'websocket';
    import FormData from 'form-data';
    const saved=[Request,Response];
    export default {async fetch(){
      const app=new Hono();app.post('/echo',async c=>c.json({message:await c.req.text()},201));
      const server=createAdaptorServer({fetch:app.fetch});
      if(Request!==saved[0]||Response!==saved[1])throw new Error('global constructors');
      const res=await supertest(server).post('/echo').type('text').send('hello').expect(201).expect('Content-Type',/json/);
      if(res.body.message!=='hello')throw new Error('local POST');
      const reply=await inject((req,res)=>{res.setHeader('x-test','ok');res.end('reply')},{method:'GET',url:'/test'});
      if(reply.headers['x-test']!=='ok'||reply.body!=='reply')throw new Error('response');
      const ws=new WebSocketServer({noServer:true});ws.close();
      if(typeof new websocket.client().connect!=='function')throw new Error('WebSocket client');
      const form=new FormData();form.append('key','data');
      if(!form.getBuffer().includes('data'))throw new Error('multipart');
      return new Response('ok');
    }}`,
    ['superagent', '@hono/node-server', 'light-my-request', 'ws', 'websocket', 'form-data'],
  );
});

test('server image exporters can consume the buffers of other packages', async (t) => {
  await check(
    t,
    `
    import QR from 'qrcode';
    import PNG from 'png-js';
    import pixels from 'get-pixels';
    import barcode from 'bwip-js';
    import { getColor } from 'colorthief';
    import sharp from 'sharp';
    import {writeFileSync} from 'node:fs';
    export default {async fetch(){
      const data=await QR.toBuffer('Worker');
      if(new PNG(data).width<=20)throw new Error('QR size');
      const png=await barcode.toBuffer({bcid:'code128',text:'sample'});
      const arr=await new Promise((resolve,reject)=>pixels(png,'image/png',(err,value)=>err?reject(err):resolve(value)));
      if(arr.shape[2]!==4||arr.shape[0]!==new PNG(png).width)throw new Error('barcode pixels');
      const path='/tmp/red.png';
      writeFileSync(path,await sharp({create:{width:12,height:12,channels:3,background:'#cc1010'}}).png({compressionLevel:3}).toBuffer());
      const color=await getColor(path);
      if(!color||color.rgb().r<180)throw new Error('palette');
      return new Response('ok');
    }}`,
    ['qrcode', 'get-pixels', 'ndarray', 'png-js', 'bwip-js', 'colorthief', 'sharp'],
  );
});

test('server rendering keeps styles and produces a PDF without a DOM', async (t) => {
  await check(
    t,
    `
    import less from 'less';
    import {styled,ServerStyleSheet} from 'styled-components';
    import {style} from '@vanilla-extract/css';
    import {setFileScope,endFileScope} from '@vanilla-extract/css/fileScope';
    import {createElement as h} from 'react';
    import {renderToString} from 'react-dom/server';
    import {Document,Page,Text,renderToBuffer} from '@react-pdf/renderer';
    export default {async fetch(){
      const css=await less.render('@fg:red;h1{color:@fg}');
      if(!css.css.includes('red'))throw new Error('less');
      const sheet=new ServerStyleSheet();
      setFileScope('heading.css.ts','worker');
      try{
        const id=style({color:'red'});
        const html=renderToString(sheet.collectStyles(h(styled.h1({color:'red'}),{id},'Heading')));
        if(!id||!html.includes(id)||!sheet.getStyleTags().includes('color:red'))throw new Error('styles');
      }finally{endFileScope();sheet.seal()}
      const pdf=await renderToBuffer(h(Document,{},h(Page,{},h(Text,{},'Report'))));
      if(!pdf.toString('ascii',0,5).startsWith('%PDF-'))throw new Error('PDF');
      return new Response('ok');
    }}`,
    ['less', 'styled-components', '@vanilla-extract/css', '@react-pdf/renderer', 'yoga-layout'],
  );
});

test('logging and audio metadata use the Worker filesystem', async (t) => {
  await check(
    t,
    `
    import fs from 'node:fs';
    import pino from 'pino';
    import whenExit from 'when-exit';
    import {parseFile} from 'music-metadata';
    export default {async fetch(){
      const off=whenExit(()=>{});off();
      const sink=pino.destination({dest:'/tmp/output.txt',sync:true});
      const log=pino(sink);log.info('hello');sink.flushSync();sink.end();
      if(!fs.readFileSync('/tmp/output.txt','utf8').includes('hello'))throw new Error('log');
      const header=Buffer.from('52494646a43e000057415645666d74201000000001000100401f0000803e00000200100064617461803e0000','hex');
      fs.writeFileSync('/tmp/sample.wav',Buffer.concat([header,Buffer.alloc(16000)]));
      const {format}=await parseFile('/tmp/sample.wav');
      if(format.duration!==1||format.sampleRate!==8000)throw new Error('metadata');
      return new Response('ok');
    }}`,
    ['pino', 'when-exit', 'music-metadata', 'strtok3'],
  );
});

test('optional packages stay optional and the chosen SQL dialect is available', async (t) => {
  await check(
    t,
    `
    import 'reflect-metadata';
    import knex from 'knex';
    import {Sequelize} from 'sequelize-typescript';
    import {AsyncLocalStorageContextManager} from '@opentelemetry/context-async-hooks';
    import {ROOT_CONTEXT,createContextKey} from '@opentelemetry/api';
    export default {async fetch(){
      const storage=new AsyncLocalStorageContextManager().enable();
      const key=createContextKey('example');
      await storage.with(ROOT_CONTEXT.setValue(key,42),async()=>{
        await Promise.resolve();if(storage.active().getValue(key)!==42)throw new Error('context');
        storage.disable();if(storage.active().getValue(key)!==undefined)throw new Error('disable');
      });
      const builder=knex({client:'pg'});
      const db=new Sequelize({dialect:'postgres',logging:false});
      try{
        const q=builder('books').select('name').where({n:3}).toSQL();
        const sql=db.getQueryInterface().queryGenerator.selectQuery('books',{attributes:['name']});
        if(q.bindings[0]!==3||!sql.includes('SELECT'))throw new Error('SQL');
      }finally{await builder.destroy();await db.close()}
      return new Response('ok');
    }}`,
    ['knex', 'sequelize-typescript', 'sequelize', '@opentelemetry/context-async-hooks'],
  );
});
