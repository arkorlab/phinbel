import test from 'node:test';

import { checkWorker } from './worker-build.mjs';

test('Prometheus returns application samples and no invented process values', async (t) => {
  await checkWorker(
    t,
    `
    import prom from 'prom-client';
  `,
    `
    for(const labels of [{},{region:'sample'}]){
      const register=new prom.Registry();
      prom.collectDefaultMetrics({register,prefix:'service_',labels});
      const counter=new prom.Counter({name:'completed_tasks_total',help:'Jobs',registers:[register]});
      counter.inc(7);
      const report=await register.metrics();
      assert.match(report,/completed_tasks_total 7/);
      assert.match(report,/service_nodejs_version_info\\{.+\\} 1/);
      const cpu=await register.getSingleMetric('service_process_cpu_user_seconds_total').get();
      assert.deepEqual(cpu.values,[]);
      assert.doesNotMatch(report,/^service_process_cpu/m);
      assert.doesNotMatch(report,/process_resident_memory_bytes/);
    }
  `,
  );
});

test('StatsD writes stream metrics, reports unavailable UDP and always closes', async (t) => {
  await checkWorker(
    t,
    `
    import StatsD from 'hot-shots';
    import {PassThrough} from 'node:stream';
  `,
    `
    const send=client=>new Promise((ok,fail)=>client.increment('rows',4,e=>e?fail(e):ok()));
    const close=client=>new Promise((ok,fail)=>client.close(e=>e?fail(e):ok()));
    const udp=new StatsD({protocol:'udp',host:'127.0.0.1'});
    await assert.rejects(send(udp),/UDP is not available/);
    await close(udp);
    const stream=new PassThrough();
    let result='';
    stream.on('data',chunk=>{result+=chunk.toString();});
    const output=new StatsD({protocol:'stream',stream});
    await send(output);
    await close(output);
    assert.match(result,/rows:4\\|c/);
  `,
  );
});

test('OpenTelemetry manual lifecycles do not advertise unavailable module hooks', async (t) => {
  await checkWorker(
    t,
    `
    import {InstrumentationBase} from '@opentelemetry/instrumentation';
  `,
    `
    class Manual extends InstrumentationBase{init(){return [];}}
    const instance=new Manual("custom","1.0.0",{enabled:false});
    assert.equal(instance.isEnabled(),false);
    instance.enable();
    assert.equal(instance.isEnabled(),true);
    instance.disable();
    assert.equal(instance.isEnabled(),false);
    class NeedsHook extends InstrumentationBase{init(){return [{name:'hook-target'}];}}
    const other=new NeedsHook('needs-hook','1');
    assert.equal(other.isEnabled(),false);
    assert.equal(other.getModuleDefinitions()[0].name,'hook-target');
  `,
  );
});
