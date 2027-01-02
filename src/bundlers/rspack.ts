import type { RspackPluginInstance } from '@rspack/core';

import { loadOptions, type PluginOptions } from '../config.js';
import { applyRspack } from '../rspack.js';

export function phinbel(inline?: PluginOptions): RspackPluginInstance {
  return {
    apply(compiler) {
      applyRspack(compiler, loadOptions(inline, compiler.context));
    },
  };
}

export default phinbel;
