// The pinned ORT Web Wasm build registers "cpu" and "wasm" aliases for
// its single CPU execution provider. Expose it through the Node API too.
export * from 'onnxruntime-web/wasm';

export function listSupportedBackends() {
  return [{ name: 'cpu', bundled: true }];
}
