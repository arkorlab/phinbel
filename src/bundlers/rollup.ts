import type { Plugin } from 'rollup';

import type { PluginOptions } from '../config.js';
import { rollupHooks } from '../rollup.js';

export function phinbel(inline?: PluginOptions): Plugin {
  return rollupHooks('rollup', inline);
}

export default phinbel;
