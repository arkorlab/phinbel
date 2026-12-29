import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';

import type { NextAdapter } from 'next';
import { createWebpackPlugin } from 'unplugin';

import { loadOptions } from './config.js';
import { unsupported, validateOptions, type Options } from './core.js';
import { isClientEntry } from './next-boundary.js';
import { ruleGroups, sourceRules } from './rules.js';
import { webpackHooks } from './webpack.js';

type NextBuildConfig = Parameters<NonNullable<NextAdapter['modifyConfig']>>[0];
export type UpwindOptions = Pick<Options, 'root' | 'mode' | 'nodeCompat' | 'exclude' | 'overrides'>;

// Next 16.2 records the build directory before loading the adapter but does
// not pass it to modifyConfig. Read the running build's context, as Upwind
// does, since a workspace may install a different copy of Next next to us.
function legacyBuildRoot() {
  const cache = createRequire(import.meta.url).cache;
  for (const filename of Object.keys(cache)) {
    if (!/[\\/]next[\\/]dist[\\/]build[\\/]build-context\.js$/.test(filename)) continue;
    const dir: unknown = cache[filename]?.exports?.NextBuildContext?.dir;
    if (typeof dir === 'string' && isAbsolute(dir)) return dir;
  }
  return process.cwd();
}

// Next externalizes some packages, including bcrypt and sharp, by default.
// An external does not pass through either the loader or the webpack resolver.
function bundleCandidates(
  config: NextBuildConfig,
  options: UpwindOptions,
  projectExternals: ReadonlySet<string>,
) {
  if (options.mode === 'audit') return;
  const external = new Set(config.serverExternalPackages);
  const targets = new Set(config.transpilePackages);
  for (const { name } of [...ruleGroups, ...sourceRules]) {
    if (!external.has(name) && !options.exclude?.includes(name)) targets.add(name);
  }
  for (const source of Object.keys(options.overrides ?? {})) {
    if (options.exclude?.includes(source)) continue;
    const name = source
      .split('/')
      .slice(0, source.startsWith('@') ? 2 : 1)
      .join('/');
    if (projectExternals.has(name)) {
      throw new Error(`[phinbel] Remove ${name} from serverExternalPackages to override it.`);
    }
    // Upwind normally leaves Redis and other drivers to its own bundler.
    // An explicit project override must reach the Next.js compiler first.
    external.delete(name);
    targets.add(name);
  }
  if (config.serverExternalPackages) {
    config.serverExternalPackages = config.serverExternalPackages.filter((name) =>
      external.has(name),
    );
  }
  config.transpilePackages = [...targets];
}

function installTurbopack(config: NextBuildConfig, options: UpwindOptions) {
  // Turbopack cannot run unplugin's resolveId. Use the file it actually
  // selected, preserving package versions and conditional exports.
  const resolveExtensions = config.turbopack?.resolveExtensions;
  const loaders = [
    {
      loader: fileURLToPath(new URL('./upwind-loader.cjs', import.meta.url)),
      options: {
        phinbel: JSON.stringify(options),
        cacheComponents: config.cacheComponents === true,
        ...(resolveExtensions && { resolveExtensions }),
      },
    },
  ];
  const packages = new Set([...unsupported.keys(), ...Object.keys(options.overrides ?? {})]);
  const entries = new Set<string>();
  for (const name of packages) {
    if (options.exclude?.includes(name)) continue;
    if (name.split('/').length !== (name.startsWith('@') ? 2 : 1)) {
      throw new Error(`[phinbel] Turbopack overrides must target a package root: ${name}`);
    }
    // The loader verifies this is the actual entry before replacing it.
    entries.add(`${name}/**/*.{js,cjs,mjs,jsx,ts,cts,mts,tsx}`);
  }
  for (const { name, entry, strategy, replacement, needsBuffer, needsStream } of ruleGroups) {
    if (packages.has(name) || options.exclude?.includes(name)) continue;
    entries.add(`${name}/${entry}`);
    // Edge resolution can reach the bundled file directly via a browser
    // mapping. Let core check its runtime requirements on that path too.
    if (options.nodeCompat === false && strategy === 'bundled' && (needsBuffer || needsStream)) {
      entries.add(`${name}/${replacement}`);
    }
  }
  for (const rule of sourceRules) {
    if (packages.has(rule.name) || options.exclude?.includes(rule.name)) continue;
    for (const entry of rule.entries) entries.add(rule.name + '/' + entry);
  }
  const merged = { ...config.turbopack?.rules };
  for (const entry of entries) {
    const glob = `**/node_modules/${entry}`;
    // Leave an existing rule for exactly this file in charge.
    merged[glob] ??= { condition: { all: ['production', { not: 'browser' }] }, loaders };
  }
  config.turbopack = { ...config.turbopack, rules: merged };
}

// The server compilation also discovers Client Components. Leave these
// modules in place so Next can generate its client references.
const nextWebpack = createWebpackPlugin<UpwindOptions, false>((options) =>
  webpackHooks(
    options,
    (file) =>
      isAbsolute(file) &&
      /\.[cm]?[jt]sx?$/.test(file) &&
      isClientEntry(file, readFileSync(file, 'utf8')),
    // Client Component dependencies inherit the SSR layer even if only
    // their parent declares 'use client'.
    (layer) => layer === 'ssr',
  ),
);

/** Decorate an existing Upwind adapter without taking ownership of its build output. */
export function phinbel(options: UpwindOptions = {}) {
  validateOptions(options);
  return (adapter: NextAdapter): NextAdapter => ({
    ...adapter,
    async modifyConfig(config, context) {
      // Upwind may mutate the config in place and selects its target here.
      const projectExternals = new Set(config.serverExternalPackages);
      const next = adapter.modifyConfig ? await adapter.modifyConfig(config, context) : config;
      // Upwind publishes the effective Node target in its own modifyConfig.
      if (
        context.phase !== 'phase-production-build' ||
        process.env.UPWIND_BUILD_TARGET === 'node'
      ) {
        return next;
      }
      const projectDir = context.projectDir ?? legacyBuildRoot();
      // A shared config may contain callbacks or Vite environments. Only
      // forward the options understood by both Next.js compilers.
      const {
        root = projectDir,
        mode,
        nodeCompat,
        exclude,
        overrides,
      } = loadOptions(options, projectDir);
      const settings = { root, mode, nodeCompat, exclude, overrides };
      bundleCandidates(next, settings, projectExternals);
      if (process.env.TURBOPACK) {
        installTurbopack(next, settings);
      } else {
        const previous = next.webpack;
        next.webpack = function (base, ctx) {
          const result = previous ? previous.call(this, base, ctx) : base;
          if (ctx.isServer && !ctx.dev) {
            result.plugins = [...(result.plugins ?? []), nextWebpack(settings)];
          }
          return result;
        };
      }
      return next;
    },
  });
}

export function withPhinbel(adapter: NextAdapter, options?: UpwindOptions): NextAdapter {
  return phinbel(options)(adapter);
}

export default phinbel;
