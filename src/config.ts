import { dirname, extname, resolve } from 'node:path';

import { createConfigLoader } from 'unconfig';

import { validateOptions, type Options } from './core.js';

export type { Options } from './core.js';

export interface PluginOptions extends Options {
  /** Select a config file or set false to use inline options only. */
  configFile?: string | false;
}

export function defineConfig(options: Options): Options {
  return options;
}

function readConfig(cwd: string, file?: string | false): Options {
  if (file === false) return {};
  // Never walk above the selected project and execute a parent workspace's
  // config accidentally. Keep JSON parsing strict, even on syntax errors.
  const loader = createConfigLoader<unknown>({
    cwd,
    stopAt: dirname(cwd),
    sources:
      file !== undefined
        ? { files: file, extensions: [], parser: extname(file) === '.json' ? 'json' : 'import' }
        : [
            {
              files: 'phinbel.config',
              extensions: ['ts', 'mts', 'cts', 'js', 'mjs', 'cjs'],
              parser: 'import',
            },
            { files: ['phinbel.config.json', 'phinbel.json'], extensions: [], parser: 'json' },
          ],
  });
  const [path] = loader.findConfigs.sync();
  if (!path) {
    if (file !== undefined) throw new Error('Config file not found: ' + file);
    return {};
  }
  try {
    const { config, sources } = loader.load.sync();
    if (sources[0] !== path || config instanceof Promise)
      throw new Error('Expected a synchronous options object');
    validateOptions(config);
    return { ...config, root: resolve(dirname(path), config.root ?? '.') };
  } catch (error) {
    throw new Error(
      'Invalid config ' + path + ': ' + (error instanceof Error ? error.message : String(error)),
    );
  }
}

/** Load once when a host knows its project directory, before resolving imports. */
export function loadOptions(inline: PluginOptions = {}, cwd = process.cwd()): Options {
  const { configFile, ...options } = inline;
  if (configFile !== undefined && configFile !== false && typeof configFile !== 'string') {
    throw new TypeError('configFile must be a path or false');
  }
  validateOptions(options);
  const project = resolve(cwd);
  const config = readConfig(project, configFile);
  return {
    ...config,
    ...options,
    root: resolve(project, options.root ?? config.root ?? '.'),
    overrides: { ...config.overrides, ...options.overrides },
  };
}
