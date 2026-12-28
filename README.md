# Phinbel

Build npm dependencies for Cloudflare Workers, including the ones imported by other packages.

Some libraries choose between a native addon and JavaScript at runtime. When a bundler cannot follow that choice, a Worker may build successfully and fail on its first request. Phinbel selects a tested implementation during module resolution. It leaves the installed files untouched.

**Phin** comes from Oddphin, Arkor’s mascot. **Phinbel** combines Phin and Babel.

[日本語](README.ja.md) · [Built-in rules](#built-in-rules) · [Next.js with Upwind](#nextjs-with-upwind) · [CLI](#cli)

## Try the source build

Use Node.js 24.10 or newer. Until the first npm release, build a tarball from this checkout.

```sh
npm ci --ignore-scripts
npm pack
```

In the application, install the resulting file with `npm install -D /path/to/phinbel-0.1.0.tgz`. The app still needs its dependencies installed. Phinbel never installs replacements or changes the lockfile at build time.

## Bundlers

```ts
// vite.config.ts
import { cloudflare } from '@cloudflare/vite-plugin';
import phinbel from 'phinbel';
import { defineConfig } from 'vite';

export default defineConfig({
  plugins: [
    phinbel.vite({ environments: ['worker'] }),
    cloudflare({ viteEnvironment: { name: 'worker' } }),
  ],
});
```

The Vite plugin applies to server environments during `vite build`. Use `environments` to select only your Worker when building multiple server targets. Client bundles and the dev optimizer are outside its scope.

Add the corresponding [unplugin](https://github.com/unjs/unplugin) instance to the plugins of the **Worker build**. Each factory accepts the same options.

| Bundler  | Plugin                                              |
| -------- | --------------------------------------------------- |
| Vite     | `phinbel.vite()`                                    |
| Rollup   | `phinbel.rollup()` before node-resolve and commonjs |
| Rolldown | `phinbel.rolldown()`                                |
| esbuild  | `phinbel.esbuild()`                                 |
| webpack  | `phinbel.webpack()`                                 |
| Rspack   | `phinbel.rspack()`                                  |

Configure the bundler to include dependencies and the `workerd` export condition. The [integration tests](test/bundlers.test.mjs) include complete build options for each host. A package already marked external cannot be inspected through its imports.

## Built-in rules

The resolver checks the import, the installed package name, the exact version and the entry selected by the bundler. A nested dependency may use a different version than your application. Each gets its own decision.

| Package                | Entry       | Same-package JS implementation |
| ---------------------- | ----------- | ------------------------------ |
| `fast-crc32c@2.0.0`    | `loader.js` | `impls/js_crc32c.js`           |
| `bufferutil@4.3.0`     | `index.js`  | `fallback.js`                  |
| `utf-8-validate@6.2.0` | `index.js`  | `fallback.js`                  |

The first rule needs global `Buffer`. The test Worker uses `nodejs_compat` with a compatibility date of 2025-10-01. Set `nodeCompat: false` if your target lacks it. This option describes the runtime and does not configure Cloudflare.

Phinbel flags `bcrypt`, `better-sqlite3` and `sharp` for review. Their APIs and runtime requirements need an application-specific decision. Unknown packages pass through. Unverified versions of registered packages are skipped. This is a finite rule set, so successful builds alone cannot establish runtime compatibility.

## CLI

```sh
npx phinbel check src/worker.ts --json
npx phinbel check --strict
npx phinbel build src/worker.ts -o dist/worker.mjs --strict
```

- `check` builds the reachable graph in memory, following replacements, without executing the application. Omit the entry to look for `src/index` or `index` in JS or TS. The JSON report includes findings, one importer trail per finding, warnings and errors. If a build fails without a dependency graph, the CLI can make a second pass in memory to recover the trails. The reported diagnostics come from the original build.
- `build` uses esbuild to write an ES module. By default it leaves Worker APIs and explicit `node:` imports for the runtime. For bare built-in names such as `events`, it first checks installed shims and browser mappings. It does not deploy, inject Wrangler polyfills or change your compatibility flags.
- Both accept `--config path.json`, `--json` and `--strict`. The flag `--strict` takes precedence over the configured mode for both commands. The default config is `phinbel.json` in the working directory. Exit codes are 0 for success, 1 for a failed check, build or installation and 2 for invalid arguments or configuration.

Set `nodeCompat: false` for a Worker without Node.js compatibility. The CLI rejects static ES imports of unavailable Node built-ins. A CommonJS `require()` or dynamic `import()` fails only when called, so a dependency can catch the error and load a JavaScript fallback. An unconditional call still fails at runtime.

### Add replacement dependencies

For example, to use `bcryptjs` for imports of `bcrypt`, including imports from another dependency, put this in `phinbel.json` after checking that the APIs you use are compatible.

```json
{ "overrides": { "bcrypt": "bcryptjs" } }
```

```sh
npx phinbel add --dry-run --json
npx phinbel add
```

`add` scans all configured overrides except those in `exclude`, even in audit mode. It needs no app entry. It collects package roots such as `@scope/shim` from `@scope/shim/worker` and follows static imports through local JS and TS adapters without running them. For a local directory, it scans the Worker entries for both `import` and `require`. Computed imports are outside this scan. The built-in rules use files already in the original package.

Review the package names with `--dry-run` first. The JSON report lists planned `packages`, actual `added` packages, `skipped` names and `errors`. Only `add` without `--dry-run` runs a package manager. It saves new packages in `dependencies` under `root` (defaulting to the working directory) and updates the lockfile. A dev-only dependency moves with its existing specifier. Existing runtime, optional and peer declarations are left alone.

Use `--config path.json` to select another config. Phinbel looks for `packageManager` or a lockfile in the package and its parents, defaulting to npm. To select a manager explicitly, pass `--package-manager npm`, `pnpm`, `yarn` or `bun`. The manager chooses versions for new packages. The install skips lifecycle scripts.

### Configuration

```json
{
  "mode": "safe",
  "nodeCompat": true,
  "exclude": ["bufferutil"],
  "overrides": {
    "legacy-library": "./src/worker-adapter.js"
  }
}
```

- `safe` applies tested rules and explicit overrides and reports known unsupported dependencies. `strict` also fails on these findings. `audit` reports proposed changes while traversing the original graph.
- `exclude` takes precedence over `overrides`, which take precedence over built-ins. Overrides map exact imports to project files or installed packages. Paths can contain a literal `#`. Replacement targets with resource queries or fragments are unsupported. Resolve them relative to `root` (the current working directory by default), using Worker export conditions and the replacement package’s browser mappings. The application owns compatibility for these mappings.
- An explicit mapping can redirect a package even if it has no Worker export. In that case a finding can omit `resolved` and show `version: "unknown"`. esbuild, webpack and Rspack select replacement exports by `import` or `require`, even when a single file uses both forms for the same dependency. For packages with only `main` and `module` fields, `require` prefers `main` and `import` prefers `module`. When the host provides no dependency kind, Phinbel tries `import` first and falls back to `require`.
- Pass the same options directly to a bundler plugin. In JS, use `onFinding(finding)` to collect decisions. The CLI reads JSON. The plugins use their explicit arguments.

## Next.js with Upwind

Install `@stayingupwind/adapter@0.10.0` alongside Phinbel in a Next.js 16 application. Use the [Upwind](https://github.com/arkorlab/upwind) adapter through Phinbel.

```js
// next.config.mjs
import { createRequire } from 'node:module';

export default {
  adapterPath: createRequire(import.meta.url).resolve('phinbel/upwind'),
};
```

For custom options, create a local adapter and point `adapterPath` to `createRequire(import.meta.url).resolve('./adapter.mjs')`.

```js
// adapter.mjs
import upwind from '@stayingupwind/adapter';
import { withPhinbel } from 'phinbel/upwind';

export default withPhinbel(upwind, {
  exclude: ['bufferutil'],
  overrides: { 'legacy-library': './src/worker-adapter.cjs' },
});
```

Run `next build` or `next build --webpack`. The adapter resolves override targets relative to the Next.js app directory, including when you run `next build apps/web` from a workspace root. To select a different directory, pass its absolute path as `root` to `withPhinbel`.

Phinbel composes the Next.js Adapter API's `modifyConfig` hook for Cloudflare production builds. Upwind retains its capabilities and `onBuildComplete` hook and writes the deployment bundle. Node targets, browser builds and development are left alone.

Both Next.js bundlers preserve package entries marked with `'use client'` so that React can identify Client Components. During App Router server rendering, Phinbel also leaves the dependencies of Client Components unchanged so they match the browser bundle. A Server Component can still use the replacement for the same import. webpack identifies this boundary by the SSR layer. Turbopack uses Next.js’s `server-only` marker for the current module graph. Keep Next.js’s default mapping for this marker. This distinction does not cover shared Pages Router page code. When Cache Components is enabled, the Turbopack loader also recognizes package roots selected by the `next-js` export condition. For extensionless package entries the loader follows the default Next.js extension order or the project’s `turbopack.resolveExtensions`. Replacement modules still use Worker conditions and extension order.

Turbopack uses a loader for selected package entry files in `node_modules`. Overrides there require a resolvable JavaScript or TypeScript package root, including JSX or TSX. A project override takes precedence over Upwind's default externalization. Remove the package from your own `serverExternalPackages` before overriding it. The loader recognizes React Server and Edge runtime entries and forwards the original entry’s ESM or CommonJS exports. Direct imports of the same physical entry share the rewrite. For an externalized parent, add the parent to Next's `transpilePackages` so the bundler can see its dependencies. A strict check cannot inspect externalized code or arbitrary computed imports.

**Next.js 16.5.3 and Edge routes.** We test the Edge runtime with the App Router on Turbopack and a Pages Router API route on webpack. In a minimal App Router project containing only route handlers, `next build --webpack` can fail to collect Edge route data because the client reference manifest is missing. We reproduced this with Next.js alone. Use Turbopack for that configuration.

## Development

```sh
npm ci --ignore-scripts
npm run format
npm test
npm run test:upwind
```

The suite builds six bundlers and runs real CLI and Cloudflare Vite bundles in local workerd through Miniflare. The additional Upwind suite runs production Next.js builds with Turbopack and webpack. CI enables both. No Cloudflare credentials or deployment are required.

See [Contributing](CONTRIBUTING.md) for rule tests and workflow SHA pins. Report vulnerabilities
privately as described in the [security policy](SECURITY.md).

## License

Copyright 2026 Arkor and Contributors. Choose either the [MIT License](LICENSE-MIT) or the
[Apache License, Version 2.0](LICENSE-APACHE). See [NOTICE](NOTICE) for attribution and trademarks.

<sub>Made by <a href="https://www.arkor.dev/">Arkor</a> and contributors</sub>
