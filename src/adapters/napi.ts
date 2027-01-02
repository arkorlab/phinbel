import { instantiateAddonSync, type WASIInstance } from '@emnapi/core';
import { asyncWork, tsfn } from '@emnapi/core/plugins';
import { createContext } from '@emnapi/runtime';
import { WASI, type IFs } from '@tybys/wasm-util';

// napi-rs async tasks in threaded builds use pthreads. Only pair methods
// whose pinned declarations supply a synchronous counterpart. Preserve the
// receiver, promise rejection, and cancellation before work starts.
function pair(target: object, name: string, sync = name + 'Sync') {
  const fn = Reflect.get(target, sync);
  if (typeof fn !== 'function' || typeof Reflect.get(target, name) !== 'function')
    throw new Error('Missing Wasm binding for ' + name);
  Object.defineProperty(target, name, {
    configurable: true,
    writable: true,
    value: async function (this: unknown, ...args: unknown[]) {
      const signal = args.at(-1);
      if (signal instanceof AbortSignal) {
        signal.throwIfAborted();
        args.pop();
      }
      return Reflect.apply(fn, this, args);
    },
  });
}

export function binding(module: WebAssembly.Module, name: string) {
  // Each module imports memory with a 979–1024 page minimum. The upstream
  // browser loaders reserve at least 250 MiB. Limit growth on Workers.
  const single = name === 'wasip1';
  const memory = new WebAssembly.Memory({ initial: 1024, maximum: 1664, shared: !single });
  // Only the resolver has filesystem access. Paths are resolved by the
  // Worker's VFS. In particular /tmp belongs to the current request.
  const wasi = new WASI({
    version: 'preview1',
    ...(name === 'resolver'
      ? {
          preopens: { '/tmp': '/tmp', '/bundle': '/bundle' },
          // wasm-util accepts a wider string type than BufferEncoding.
          fs: process.getBuiltinModule('node:fs') as unknown as IFs,
        }
      : {}),
  });
  const { addonModule } = instantiateAddonSync(module, {
    // This synchronous WASI provides the reactor initialize API. The
    // utility declarations also cover asynchronous command modules.
    wasi: wasi as WASIInstance,
    context: createContext(),
    asyncWorkPoolSize: 0,
    reuseWorker: false,
    plugins: [asyncWork, tsfn],
    onCreateWorker() {
      throw new Error('This Wasm operation requires OS threads, which are unavailable in Workers');
    },
    overwriteImports(imports) {
      imports.env = { ...imports.env, ...imports.napi, ...imports.emnapi, memory };
      return imports;
    },
    beforeInit({ instance }) {
      for (const [key, fn] of Object.entries(instance.exports)) {
        if (key.startsWith('__napi_register__') && typeof fn === 'function') fn();
      }
    },
  });
  const api = addonModule.exports;
  switch (name) {
    case 'pinyin':
      pair(api, 'asyncPinyin', 'pinyin');
      break;
    case 'image':
      for (const key of ['compressJpeg', 'losslessCompressPng', 'pngQuantize']) pair(api, key);
      for (const key of [
        'metadata',
        'rawPixels',
        'webp',
        'webpLossless',
        'avif',
        'heic',
        'png',
        'jpeg',
        'bmp',
        'ico',
        'tiff',
        'pnm',
        'tga',
        'farbfeld',
      ])
        pair(api.Transformer.prototype, key);
      break;
    case 'resolver': {
      const proto = api.ResolverFactory.prototype;
      pair(proto, 'async', 'sync');
      for (const key of ['findTsconfig', 'resolveFile', 'resolveDts'])
        pair(proto, key + 'Async', key + 'Sync');
      break;
    }
  }
  return api;
}
