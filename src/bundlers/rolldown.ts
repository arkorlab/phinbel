import type { Plugin } from 'rolldown';

import type { PluginOptions } from '../config.js';
import { rollupHooks } from '../rollup.js';

export function phinbel(inline?: PluginOptions): Plugin {
  const { rolldown, ...hooks } = rollupHooks('rolldown', inline);
  return { ...hooks, ...rolldown };
}

export default phinbel;
