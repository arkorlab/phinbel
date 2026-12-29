import { createAdapter, type UpwindPlugin } from '@stayingupwind/adapter';
import { defineConfig } from 'phinbel/config';
import { defaultRegistry, defineRegistry, type CompatibilityRegistry } from 'phinbel/registry';
import phinbel from 'phinbel/upwind';
import vite from 'phinbel/vite';

const plugin: UpwindPlugin = phinbel();
export default createAdapter({ plugins: [plugin] });

// @ts-expect-error The factory now returns a plugin object.
phinbel()(createAdapter());

const registry: CompatibilityRegistry = defineRegistry({
  ...defaultRegistry,
  rules: [
    ...defaultRegistry.rules,
    {
      name: 'portable-driver',
      version: '1.0.0',
      entry: 'index.js',
      replacement: 'worker.js',
      reason: 'Avoid the native binding',
    },
  ],
});
const options = defineConfig({ registry });
vite(options);
createAdapter({ plugins: [phinbel(options), phinbel({ registry: false })] });

// @ts-expect-error A registry is declarative data.
defineConfig({ registry: 'https://example.com/registry.json' });
