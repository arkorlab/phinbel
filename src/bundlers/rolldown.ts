import type { Plugin } from 'rolldown';

import type { PluginOptions } from '../config.js';
import { rollupHooks } from '../rollup.js';

export function phinbel(inline?: PluginOptions): Plugin {
  return rollupHooks('rolldown', inline);
}

export default phinbel;
