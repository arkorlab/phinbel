import test from 'node:test';

import { checkWorker } from './worker-build.mjs';

test('thread-stream queues every flush behind writes and awaits the destination', (t) =>
  checkWorker(
    t,
    `
    import ThreadStream from 'thread-stream';
    import {readFileSync} from 'node:fs';
    import {once} from 'node:events';
  `,
    `
    for(const mode of ['callback','promise','sync']){
      const file='/tmp/'+mode;
      const stream=new ThreadStream({
        filename:new URL('./drain.cjs',import.meta.url),workerData:{file,mode},bufferSize:1
      });
      const drain=once(stream,'drain');
      assert.equal(stream.write('data'),false);
      let called=0;
      const callback=e=>{assert.ifError(e);called++};
      stream.flush(callback);
      stream.flush(callback);
      await new Promise((ok,fail)=>stream.flush(e=>e?fail(e):ok()));
      await drain;
      assert.equal(called,2);
      assert.equal(readFileSync(file,'utf8'),'data|||');
      stream.flush();
      const close=once(stream,'close');
      stream.end('!');
      await close;
      assert.equal(readFileSync(file,'utf8'),'data||||!');
    }
  `,
    undefined,
    {
      'drain.cjs': `
        const {Writable}=require('node:stream');
        const {appendFileSync}=require('node:fs');
        module.exports=({file,mode})=>{
          const out=new Writable({write(data,encoding,done){
            queueMicrotask(()=>{appendFileSync(file,data);done()});
          }});
          const mark=()=>appendFileSync(file,'|');
          if(mode==='sync')out.flushSync=mark;
          if(mode==='promise')out.flush=async()=>{await Promise.resolve();mark()};
          if(mode==='callback')out.flush=done=>queueMicrotask(()=>{mark();done()});
          return out;
        };
      `,
    },
  ));

test('thread-stream delivers a failed flush to the callback and the error event', (t) =>
  checkWorker(
    t,
    `
    import ThreadStream from 'thread-stream';
    import {once} from 'node:events';
  `,
    `
    const stream=new ThreadStream({filename:new URL('./fail.cjs',import.meta.url)});
    const failed=once(stream,'error');
    const closed=new Promise(ok=>stream.once('close',ok));
    const report=await new Promise(ok=>stream.flush(ok));
    const [error]=await failed;
    assert.match(error.message,/flush failed/);
    assert.match(report.message,/flush failed/);
    await closed;
    assert.match((await new Promise(ok=>stream.flush(ok))).message,/exited/);
  `,
    undefined,
    {
      'fail.cjs': `
        const {Writable}=require('node:stream');
        module.exports=()=>{
          const out=new Writable({write(data,encoding,done){done()}});
          out.flush=async()=>{throw new Error('flush failed')};
          return out;
        };
      `,
    },
  ));
