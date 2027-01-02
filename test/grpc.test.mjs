import test from 'node:test';

import { checkWorker } from './worker-build.mjs';

const imports = `
import grpc from '@grpc/grpc-js';
import {handleAsNodeRequest} from 'cloudflare:node';
const serialize=v=>Buffer.from(JSON.stringify(v));
const deserialize=b=>JSON.parse(b.toString());
const method=(name,requestStream=false,responseStream=false)=>({
  path:'/Math/'+name,requestStream,responseStream,
  requestSerialize:serialize,requestDeserialize:deserialize,
  responseSerialize:serialize,responseDeserialize:deserialize,
});
const methods={double:method('Double'),count:method('Count',false,true),sum:method('Sum',true,false)};
const Client=grpc.makeGenericClientConstructor(methods,'Math');
const meta=(key,value)=>{const m=new grpc.Metadata();m.set(key,value);return m;};
const bind=(server,address='127.0.0.1:0')=>new Promise((ok,fail)=>server.bindAsync(address,grpc.ServerCredentials.createInsecure(),(e,port)=>e?fail(e):ok(port)));
function create(){
 const server=new grpc.Server();
 server.addService(methods,{
   double(call,done) {
     if(call.request.value<0)return done({code:grpc.status.INVALID_ARGUMENT,details:'Negative number'});
     call.sendMetadata(meta('received',call.metadata.get('label')[0]??'none'));
     done(null,{value:call.request.value*2},meta('reply-bin',Buffer.from([3,9])));
   },
   count(call){for(let i=0;i<call.request.count;i++)call.write(i);call.end();},
   sum(call,done){let sum=0;call.on('data',value=>sum+=value);call.on('end',()=>done(null,sum));}
 });
 return server;
}
`;

test('Worker loopback gRPC transports messages, metadata, trailers and status', (t) =>
  checkWorker(
    t,
    imports,
    `const server=create();
 const port=await bind(server);
 const client=new Client('localhost:'+port,grpc.credentials.createInsecure());
 try{
   await new Promise((ok,fail)=>client.waitForReady(Date.now()+1000,e=>e?fail(e):ok()));
   const headers=[];
   const status=[];
   const invoke=(value,deadline=Date.now()+2500)=>new Promise((ok,fail)=>{
     const call=client.double({value},meta('label','original'),{deadline},(e,res)=>e?fail(e):ok(res));
     call.on('metadata',m=>headers.push(...m.get('received')));
     call.on('status',s=>status.push(s));
   });
   assert.deepEqual(await invoke(21),{value:42});
   assert.deepEqual(headers,['original']);
   assert.deepEqual(status[0].metadata.get('reply-bin'),[Buffer.from([3,9])]);
   await assert.rejects(invoke(-1),{code:grpc.status.INVALID_ARGUMENT,details:'Negative number'});
   await assert.rejects(invoke(1,Date.now()-1),{code:grpc.status.DEADLINE_EXCEEDED});
 }finally{client.close();server.forceShutdown();}`,
  ));

test('binary gRPC-Web requests reach the registered Worker HTTP handler', (t) =>
  checkWorker(
    t,
    imports,
    `const server=create();
 const port=await bind(server);
 const url='http://localhost:'+port+'/Math/Double';
 const packet=serialize({value:5});
 const frame=Buffer.alloc(5+packet.length);
 frame.writeUInt32BE(packet.length,1);
 packet.copy(frame,5);
 const send=(path,type)=>handleAsNodeRequest(port,new Request(path,{method:'POST',headers:{'content-type':type,'label':'direct'},body:frame}));
 try{
   const r=await send(url,'application/grpc-web+proto');
   assert.equal(r.status,200);
   assert.equal(r.headers.get('received'),'direct');
   const buf=Buffer.from(await r.arrayBuffer());
   const end=5+buf.readUInt32BE(1);
   assert.equal(buf[0],0);
   assert.deepEqual(deserialize(buf.subarray(5,end)),{value:10});
   assert.equal(buf[end],128);
   assert.match(buf.subarray(end+5).toString(),/grpc-status: 0/);
   const missing=await send(url+'NotFound','application/grpc-web');
   assert.match(await missing.text(),/grpc-status: 12/);
   assert.equal((await send(url,'application/json')).status,415);
   await assert.rejects(bind(server,'0.0.0.0:0'),/loopback/);
 }finally{await new Promise(r=>server.tryShutdown(r));}`,
  ));

test('Worker gRPC decodes server streams and half-closed client streams', (t) =>
  checkWorker(
    t,
    imports,
    `const server=create();
 const port=await bind(server);
 const client=new Client('127.0.0.1:'+port,grpc.credentials.createInsecure());
 const options={deadline:Date.now()+3000};
 try{
   const items=[];
   const stream=client.count({count:4},options);
   await new Promise((ok,fail)=>stream.on('data',x=>items.push(x)).on('end',ok).on('error',fail));
   assert.deepEqual(items,[0,1,2,3]);
   const sum=await new Promise((ok,fail)=>{
     const call=client.sum(options,(e,value)=>e?fail(e):ok(value));
     call.on('error',fail);
     call.write(5);
     call.end(6);
   });
   assert.equal(sum,11);
 }finally{client.close();server.forceShutdown();}`,
  ));
