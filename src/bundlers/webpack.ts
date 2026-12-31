import type { WebpackPluginInstance } from 'webpack';

import { loadOptions, type PluginOptions } from '../config.js';
import { webpackHooks } from '../webpack.js';

export function phinbel(inline?: PluginOptions): WebpackPluginInstance {
  return {
    apply(compiler) {
      webpackHooks(loadOptions(inline, compiler.context)).webpack(compiler);
    },
  };
}

export default phinbel;
