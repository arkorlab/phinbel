import test from 'node:test';

import { checkWorker } from './worker-build.mjs';

test('TensorFlow.js runs matrix multiplication on the Wasm backend', (t) =>
  checkWorker(
    t,
    `import * as tf from '@tensorflow/tfjs-core';
 import '@tensorflow/tfjs-backend-wasm';`,
    `assert.ok(await tf.setBackend('wasm'));
 await tf.ready();
 const n=tf.memory().numTensors;
 const product=tf.tidy(()=>tf.matMul(tf.tensor2d([[2,3],[-1,0]]),tf.tensor2d([[4],[7]])));
 assert.deepEqual(product.shape,[2,1]);
 assert.deepEqual([...await product.data()],[29,-4]);
 product.dispose();
 assert.equal(tf.memory().numTensors,n);`,
    /tfjs-backend-wasm.*\.wasm$/,
  ));

// ONNX opset 13, one float input x, one Neg node, one float output y.
const inference = `const model=Buffer.from('CAg6NwoLCgF4EgF5IgNOZWcSBnNhbXBsZVoPCgF4EgoKCAgBEgQKAggBYg8KAXkSCgoICAESBAoCCAFCBAoAEA0=','base64');
 const session=await ort.InferenceSession.create(new Uint8Array(model),{executionProviders:[provider]});
 try{
   for(const number of [-1.5,723]){
     const result=await session.run({x:new ort.Tensor('float32',Float32Array.of(number),[1])});
     assert.equal(result.y.data[0],-number);
   }
   await assert.rejects(()=>session.run({}));
 }finally{await session.release();}`;

test('ONNX Runtime Web loads the model without fetching worker scripts', (t) =>
  checkWorker(
    t,
    `import * as ort from 'onnxruntime-web';`,
    `const provider='wasm';` + inference,
    /ort-wasm-simd-threaded.*\.wasm$/,
  ));

test('ONNX Runtime Node exposes only the linked CPU provider and runs a model', (t) =>
  checkWorker(
    t,
    `import * as ort from 'onnxruntime-node';`,
    `const providers=ort.listSupportedBackends();
 assert.deepEqual(providers.map(b=>b.name),['cpu']);
 const provider=providers[0].name;` + inference,
    /ort-wasm-simd-threaded.*\.wasm$/,
  ));
