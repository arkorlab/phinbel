import { Input, compress, decompress, memoryLimit, type Options } from './core.js';
import { LZMAError } from './errors.js';

export { versionString, checkIsSupported } from './core.js';

const defaultMemlimit = 256 * 1024 * 1024;

// The high-level Web API can run immediately. Raw WASM pointers and custom
// Emscripten loaders have no equivalent in the JS implementation.
function unavailable(): never {
  throw new Error('Raw liblzma WASM bindings are unavailable in a Worker');
}
export {
  unavailable as autoDecoderInit,
  unavailable as code,
  unavailable as decoderInit,
  unavailable as encoderInit,
  unavailable as end,
  unavailable as memusage,
  unavailable as processStream,
  unavailable as getModule,
};
export async function initModule(loader?: unknown) {
  if (loader !== undefined) unavailable();
}
export function resetModule() {
  /* No WASM instance to dispose. */
}

// Keep the error constructors of the importing package, including when
// two releases are installed in different parts of the dependency tree.
export function bindings(createError: (errno: number, message?: string) => Error) {
  function run<T>(fn: () => T) {
    try {
      return fn();
    } catch (error) {
      if (error instanceof LZMAError) throw createError(error.errno, error.message);
      throw error;
    }
  }
  function stream(fn: typeof compress, options: Options = {}) {
    const input = new Input();
    return new TransformStream<Uint8Array, Uint8Array>({
      transform(bytes) {
        input.write(bytes);
      },
      flush(controller) {
        controller.enqueue(run(() => fn(input.take(), options)));
      },
    });
  }
  return {
    easyBufferEncode(input: Uint8Array, preset: number, check?: number) {
      return run(() => compress(input, { preset, check }));
    },
    streamBufferDecode(input: Uint8Array, memlimit: number | bigint = defaultMemlimit) {
      return run(() => decompress(input, { memlimit }));
    },
    validateMemlimit(limit: number | bigint) {
      run(() => memoryLimit(limit));
    },
    createXz(options?: Options) {
      return stream(compress, options);
    },
    createUnxz(options?: Options) {
      return stream(decompress, { memlimit: options?.memlimit ?? defaultMemlimit });
    },
  };
}
