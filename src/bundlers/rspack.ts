import type { RspackPluginInstance } from '@rspack/core';

import { loadOptions, type PluginOptions } from '../config.js';
import { createResolver } from '../core.js';
import { applyRspack } from '../rspack.js';

export function phinbel(inline?: PluginOptions): RspackPluginInstance {
  return {
    apply(compiler) {
      const options = loadOptions(inline, compiler.context);
      applyRspack(compiler, createResolver(options), options);
    },
  };
}

export default phinbel;
