import type { Plugin } from 'rollup';

import type { PluginOptions } from '../config.js';
import { rollupHooks } from '../rollup.js';

export function phinbel(inline?: PluginOptions): Plugin {
  const { rollup, ...hooks } = rollupHooks('rollup', inline);
  return { ...hooks, ...rollup };
}

export default phinbel;
