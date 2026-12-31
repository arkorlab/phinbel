import type { RsbuildPlugin } from '@rsbuild/core';

import type { PluginOptions } from '../config.js';
import rspackPlugin from './rspack.js';

export function phinbel(inline?: PluginOptions): RsbuildPlugin {
  return {
    name: 'phinbel',
    setup(api) {
      api.modifyRspackConfig((config) => {
        config.plugins.push(rspackPlugin(inline));
      });
    },
  };
}

export default phinbel;
