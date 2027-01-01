import type { Plugin } from 'vite';

import type { PluginOptions } from '../config.js';
import { rollupHooks } from '../rollup.js';

export function phinbel(inline?: PluginOptions): Plugin {
  const { vite, ...hooks } = rollupHooks('vite', inline);
  return { ...hooks, ...vite };
}

export default phinbel;
