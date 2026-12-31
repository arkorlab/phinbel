import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import test from 'node:test';

import { createResolver } from 'phinbel';

import { checkWorker } from './worker-build.mjs';

test('pidusage is a diagnostic, with no substitute process measurements', () => {
  const reports = [];
  const resolver = createResolver({ onFinding: (f) => reports.push(f) });
  assert.equal(resolver.resolve('pidusage', import.meta.filename), undefined);
  assert.equal(reports[0].action, 'unsupported');
  assert.match(reports[0].reason, /per-PID/);
  assert.throws(
    () => createResolver({ mode: 'strict' }).resolve('pidusage', import.meta.filename),
    /per-PID/,
  );
  assert.equal(createResolver({ exclude: ['pidusage'] }).has('pidusage'), false);
});

test('the Restify rule is confined to the published CPU plugin', async () => {
  const require = createRequire(import.meta.url);
  const file = require.resolve('restify/lib/plugins/cpuUsageThrottle.js');
  const source = await readFile(file, 'utf8');
  const resolver = createResolver();
  const output = resolver.transform(file, source);
  assert.match(output, /ENOTSUP/);
  assert.doesNotMatch(output, /pidusage|setTimeout/);
  assert.equal(resolver.transform(file, output), undefined);
  assert.equal(resolver.transform(file, source.replaceAll('pidusage', 'custom')), undefined);
  assert.equal(resolver.transform(require.resolve('restify/lib/plugins'), source), undefined);
  for (const options of [{ mode: 'audit' }, { registry: false }, { exclude: ['restify'] }]) {
    assert.equal(createResolver(options).transform(file, source), undefined);
  }
});

test('Restify serves routes in strict mode and reports the unavailable CPU throttle', (t) =>
  checkWorker(
    t,
    `import restify from 'restify';
     import supertest from 'supertest';`,
    `
    const app=restify.createServer();
    assert.throws(()=>restify.plugins.cpuUsageThrottle({limit:0.5}),{code:'ENOTSUP'});
    app.use(restify.plugins.queryParser());
    app.get('/hello/:name',function(req,res,next){
      res.send({name:req.params.name,lang:req.query.lang});
      return next();
    });
    await supertest(app.server).get('/hello/worker?lang=ja').expect(200,{name:'worker',lang:'ja'});
  `,
  ));

test('host utilities expose runtime metadata and decline unavailable samples', (t) =>
  checkWorker(
    t,
    `import {OSUtils} from 'node-os-utils';
 import os from 'os-utils'; import si from 'systeminformation';`,
    `assert.equal(os.platform(),process.platform);
 assert.equal(await si.version(),'6.6.2');
 await assert.rejects(si.mem(),{code:'ENOTSUP'});
 for(const name of ['cpuUsage','cpuFree','cpuCount','freemem','totalmem','freeCommand','loadavg'])
   assert.throws(()=>os[name](()=>{}),{code:'ENOTSUP'});
 const monitors=new OSUtils();
 assert.equal(monitors.getPlatformInfo().version,process.version);
 for (const sample of [await monitors.memory.info(),await monitors.cpu.info()]) {
   assert.equal(sample.success,false);
   assert.equal(sample.error.code,'PLATFORM_NOT_SUPPORTED');
 }
 monitors.destroy();`,
  ));

test('Sentry creates integrations for disabled sampling but cannot start a CPU profile', (t) =>
  checkWorker(
    t,
    `import {nodeProfilingIntegration} from '@sentry/profiling-node';
 const cjs=require('@sentry/profiling-node');`,
    `for(const factory of [nodeProfilingIntegration,cjs.nodeProfilingIntegration]){
 const integration=factory();
 assert.equal(integration.name,'ProfilingIntegration');
 const listeners=[];
 integration.setup({getOptions:()=>({profileSessionSampleRate:0}),on:(event,fn)=>listeners.push([event,fn])});
 assert.equal(listeners[0][0],'beforeSendEvent');
 const event={};
 listeners[0][1](event);
 assert.deepEqual(event,{});
 assert.throws(()=>factory().setup({getOptions:()=>({profileSessionSampleRate:1})}),{code:'ENOTSUP'});
 }`,
  ));

test('deasync returns immediately settled callbacks and refuses to block the event loop', (t) =>
  checkWorker(
    t,
    "import deasync from 'deasync';",
    `const add=deasync(function(x,cb){cb(null,this.base+x)});
 assert.equal(add.call({base:2},8),10);
 assert.throws(()=>deasync(cb=>cb(new Error("sample error")))(),/sample error/);
 deasync.loopWhile(()=>false);
 for(const invoke of [()=>deasync.loopWhile(()=>true),()=>deasync.sleep(1),()=>deasync.runLoopOnce(),()=>deasync(cb=>setTimeout(cb,1))()]){
   assert.throws(invoke,{code:'ENOTSUP'});
 }`,
  ));
