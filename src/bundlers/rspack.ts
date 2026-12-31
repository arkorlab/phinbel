import type { RspackPluginInstance } from '@rspack/core';

import { loadOptions, type PluginOptions } from '../config.js';
import { createResolver } from '../core.js';
import { applyRspack } from '../rspack.js';
import { compilerRuntime } from '../webpack.js';

export function phinbel(inline?: PluginOptions): RspackPluginInstance {
  return {
    apply(compiler) {
      const options = loadOptions(inline, compiler.context);
      const runtime = compilerRuntime(options, compiler);
      const { target } = runtime;
      applyRspack(
        compiler,
        createResolver(options, runtime),
        target ? { ...options, nodeCompat: target.globalBuffer } : options,
      );
    },
  };
}

export default phinbel;
