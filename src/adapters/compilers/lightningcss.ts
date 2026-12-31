import * as wasm from 'lightningcss-wasm';

// The binding accepts and returns Uint8Array. Lightning CSS consumers often
// call Buffer.toString() on the generated CSS or on the source map.
function bytes<T extends { code: Uint8Array; map?: Uint8Array | null | void }>(result: T) {
  return {
    ...result,
    code: Buffer.from(result.code),
    map: result.map ? Buffer.from(result.map) : result.map,
  };
}
export const transform = (options: Parameters<typeof wasm.transform>[0]) =>
  bytes(wasm.transform(options));
export const transformStyleAttribute = (
  options: Parameters<typeof wasm.transformStyleAttribute>[0],
) => bytes(wasm.transformStyleAttribute(options));
export const bundle = (options: Parameters<typeof wasm.bundle>[0]) => bytes(wasm.bundle(options));
export const bundleAsync = async (options: Parameters<typeof wasm.bundleAsync>[0]) =>
  bytes(await wasm.bundleAsync(options));
export { browserslistToTargets, Features, composeVisitors } from 'lightningcss-wasm';
