import { createUnplugin } from 'unplugin';

import esbuildPlugin from './bundlers/esbuild.js';
import rsbuildPlugin from './bundlers/rsbuild.js';
import rspackPlugin from './bundlers/rspack.js';
import webpackPlugin from './bundlers/webpack.js';
import type { PluginOptions } from './config.js';
import { rollupHooks } from './rollup.js';

export { createResolver, validateOptions, type Finding, type Options } from './core.js';
export { sourceRules } from './rules.js';
export { defineConfig, type PluginOptions } from './config.js';
export {
  defaultRegistry,
  defineRegistry,
  rules,
  unsupported,
  type CompatibilityRegistry,
  type CompatibilityRule,
} from './registry.js';

export const phinbel = createUnplugin<PluginOptions | undefined, false>((inline = {}, meta) => {
  const name = 'phinbel';

  // Reuse the native factories so their subpath exports can skip loading
  // unplugin and the integrations for other hosts.
  if (meta.framework === 'webpack') return { name, webpack: webpackPlugin(inline).apply };
  if (meta.framework === 'rspack') return { name, rspack: rspackPlugin(inline).apply };
  if (meta.framework === 'rsbuild') return { name, rsbuild: rsbuildPlugin(inline) };
  if (meta.framework === 'esbuild') return { name, esbuild: esbuildPlugin(inline) };

  return rollupHooks(meta.framework, inline);
});

export default phinbel;
