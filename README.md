# Phinbel

Build npm dependencies for Cloudflare Workers, including the ones imported by other packages.

Some libraries choose between a native addon and JavaScript at runtime. When a bundler cannot follow that choice, a Worker may build successfully and fail on its first request. Phinbel selects a tested implementation during module resolution. It leaves the installed files untouched.

**Phin** comes from Oddphin, Arkor’s mascot. **Phinbel** combines Phin and Babel.

[日本語](README.ja.md) · [Built-in rules](#built-in-rules) · [Compatibility registry](#compatibility-registry) · [Next.js with Upwind](#nextjs-with-upwind) · [CLI](#cli)

## Try the source build

Use Node.js 24.10 or newer and pnpm 12.18.0. Until the first npm release, build a tarball from this checkout. The `pnpm pack` command runs `pnpm run build` automatically.

```sh
pnpm install --frozen-lockfile
pnpm pack
```

In the application, install the resulting file with `pnpm add -D --ignore-scripts /path/to/phinbel-0.1.0.tgz`. This skips install scripts for this command. On supported platforms, esbuild loads its binary from an optional dependency without running its install script. The app still needs its dependencies installed. Phinbel never installs replacements or changes the lockfile at build time.

## Bundlers

Import the plugin for your bundler and add `phinbel()` to the Worker build. The built-in rules work without a configuration file or plugin options.

```ts
// vite.config.ts
import { cloudflare } from '@cloudflare/vite-plugin';
import phinbel from 'phinbel/vite';
import { defineConfig } from 'vite';

export default defineConfig({
  plugins: [phinbel(), cloudflare()],
});
```

Each entry exports the same factory as both `default` and `phinbel`. For example, a webpack configuration can use `import phinbel from 'phinbel/webpack'` and `plugins: [phinbel()]`.

| Bundler  | Import path        |
| -------- | ------------------ |
| Vite     | `phinbel/vite`     |
| Rollup   | `phinbel/rollup`   |
| Rolldown | `phinbel/rolldown` |
| esbuild  | `phinbel/esbuild`  |
| webpack  | `phinbel/webpack`  |
| Rspack   | `phinbel/rspack`   |
| Rsbuild  | `phinbel/rsbuild`  |

The root export still exposes `phinbel.vite()` and the other unplugin factories. On Rollup, put Phinbel before node-resolve and commonjs. On Vite, the plugin runs in server environments during `pnpm exec vite build`. Set `environments` only when you need to restrict the plugin to specific server environments. Client bundles and the dev optimizer are outside its scope.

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

## Compatibility registry

The CLI, bundler plugins and Upwind use `defaultRegistry` automatically. To share your own decisions, set `registry` in `phinbel.config.ts` or pass `phinbel({ registry })` directly. The following example uses fictional packages.

```ts
// phinbel.config.ts
import { defineConfig } from 'phinbel/config';
import { defineRegistry } from 'phinbel/registry';

export default defineConfig({
  registry: defineRegistry({
    rules: [
      {
        name: 'portable-driver',
        version: '1.0.0',
        entry: 'dist/native.cjs',
        replacement: 'dist/worker.mjs',
        reason: 'Use the portable driver instead of the native binding.',
      },
    ],
    unsupported: { 'native-only': 'Requires a native addon.' },
  }),
});
```

A custom registry replaces both built-in sections. Omitted sections are empty. To extend the defaults, import `defaultRegistry` from `phinbel/registry` and use `defineRegistry({ ...defaultRegistry, rules: [...defaultRegistry.rules, myRule] })`. You can also import a registry object from a shared package or provide the same data in JSON. `defineRegistry` validates and freezes a copy. The public types are `CompatibilityRule` and `CompatibilityRegistry`.

- Use exact package names, versions and entry paths. Both paths use `/` relative to the same installed package. Paths must be literal, without `./`, `..`, globs or queries. Add `needsBuffer: true` if the implementation requires global `Buffer`. Test custom rules in your Worker.
- `unsupported` maps a package name to a reason for all versions. Duplicate rules for the same name, version and entry, chained replacements within a version, or marking a package both supported and unsupported, fail validation.
- Set `registry: false` to disable automatic replacements and unsupported-package checks. `exclude` and `overrides` still apply, in that order. Use `overrides` for a different package and `phinbel add` to install it. Registry rules only select files already installed.

For a single invocation of `check`, `build` or `add`, `--registry` takes precedence over the project registry. Supply a JSON file relative to the working directory containing the registry object itself, `default` for the built-ins or `none` to disable them. This option leaves the npm registry unchanged.

```sh
pnpm exec phinbel check --registry ./workers.json --strict
pnpm exec phinbel build src/worker.ts -o dist/worker.mjs --registry default
pnpm exec phinbel check --registry none --json
```

## CLI

```sh
pnpm exec phinbel check src/worker.ts --json
pnpm exec phinbel check --strict
pnpm exec phinbel build src/worker.ts -o dist/worker.mjs --strict
```

- `check` builds the reachable graph in memory, following replacements, without executing the application. Omit the entry to look for `src/index` or `index` in JS or TS. The JSON report includes findings, one importer trail per finding, warnings and errors. If a build fails without a dependency graph, the CLI can make a second pass in memory to recover the trails. The reported diagnostics come from the original build.
- `build` uses esbuild to write an ES module. By default it leaves Worker APIs and explicit `node:` imports for the runtime. For bare built-in names such as `events`, it first checks installed shims and browser mappings. It does not deploy, inject Wrangler polyfills or change your compatibility flags.
- Both accept `--config path/to/file.ts`, `--json` and `--strict`. The flag `--strict` takes precedence over the configured mode for both commands. Exit codes are 0 for success, 1 for a failed check, build or installation and 2 for invalid arguments or configuration.

Set `nodeCompat: false` for a Worker without Node.js compatibility. The CLI rejects static ES imports of unavailable Node built-ins. A CommonJS `require()` or dynamic `import()` fails only when called, so a dependency can catch the error and load a JavaScript fallback. An unconditional call still fails at runtime.

### Add replacement dependencies

For example, to use `bcryptjs` for imports of `bcrypt`, including imports from another dependency, put this in `phinbel.config.ts` after checking that the APIs you use are compatible.

```ts
import { defineConfig } from 'phinbel';

export default defineConfig({ overrides: { bcrypt: 'bcryptjs' } });
```

```sh
pnpm exec phinbel add --dry-run --json
pnpm exec phinbel add
```

`add` scans all configured overrides except those in `exclude`, even in audit mode. It needs no app entry. It collects package roots such as `@scope/shim` from `@scope/shim/worker` and follows static imports through local JS and TS adapters without running them. For a local directory, it scans the Worker entries for both `import` and `require`. Computed imports are outside this scan. The built-in rules use files already in the original package.

Review the package names with `--dry-run` first. The JSON report lists planned `packages`, actual `added` packages, `skipped` names and `errors`. Only `add` without `--dry-run` runs a package manager. It saves new packages in `dependencies` under `root` (defaulting to the working directory) and updates the lockfile. A dev-only dependency moves with its existing specifier. Existing runtime, optional and peer declarations are left alone.

Use `--config path/to/file.ts` to select another config. Phinbel looks for `packageManager`, a lockfile or `pnpm-workspace.yaml` in the package and its parents. If it finds none, it uses pnpm. To choose explicitly, pass `--package-manager` followed by `pnpm`, `npm`, `yarn` or `bun`. The manager chooses versions for new packages. The install skips lifecycle scripts.

### Configuration

Skip this file for the built-in rules. To customize the CLI, bundler plugins and Upwind in one place, create `phinbel.config.ts` at the project root.

```ts
import { defineConfig } from 'phinbel';

export default defineConfig({
  exclude: ['bufferutil'],
  overrides: { 'legacy-library': './src/worker-adapter.js' },
});
```

Phinbel uses [unconfig](https://github.com/antfu-collective/unconfig) to read the first matching file in the project directory. It prefers `phinbel.config.ts`, followed by `.mts`, `.cts`, `.js`, `.mjs`, `.cjs`, `.json` and finally the original `phinbel.json`. JS and TS configs run as trusted code, including during a dry run. Export a synchronous options object. `defineConfig` is optional and is also available from `phinbel/config`.

The project directory is the CLI working directory, Vite root, webpack or Rspack context, esbuild `absWorkingDir` or Next.js app directory. Other hosts use the working directory. A relative `root` in a file is resolved against that file's directory. The CLI accepts `--config path/to/file.ts`. Bundler factories accept `configFile` to select a file or `false` to skip discovery. Inline options take precedence. Override mappings merge by key and arrays replace the configured list.

- `safe` applies tested rules and explicit overrides and reports known unsupported dependencies. `strict` also fails on these findings. `audit` reports proposed changes while traversing the original graph.
- `exclude` takes precedence over `overrides`, which take precedence over the active registry. Overrides map exact imports to project files or installed packages. Paths can contain a literal `#`. Replacement targets with resource queries or fragments are unsupported. Resolve them relative to `root` (the project directory by default), using Worker export conditions and the replacement package’s browser mappings. The application owns compatibility for these mappings.
- An explicit mapping can redirect a package even if it has no Worker export. In that case a finding can omit `resolved` and show `version: "unknown"`. esbuild, webpack and Rspack select replacement exports by `import` or `require`, even when a single file uses both forms for the same dependency. For packages with only `main` and `module` fields, `require` prefers `main` and `import` prefers `module`. When the host provides no dependency kind, Phinbel tries `import` first and falls back to `require`.
- Pass the same options directly to a bundler plugin. In JS, use `onFinding(finding)` to collect decisions.

## Next.js with Upwind

The default export of `phinbel/upwind` returns an `UpwindPlugin`. Add it to the `plugins` array in your existing adapter or create an adapter module in your Next.js app. Upwind handles build completion and deployment output.

**Requires the plugin API from [Upwind #955](https://github.com/arkorlab/upwind/pull/955).** The npm release `@stayingupwind/adapter@0.10.0` ignores `plugins`. Use a build that includes #955. Phinbel tests against the [merged revision](https://github.com/arkorlab/upwind/commit/73825c9bf6370dedd27b5c8fb846803f04280c42).

To try it before release, run `pnpm install --frozen-lockfile` in the Upwind checkout. Then use [Upwind’s packing commands](https://github.com/arkorlab/upwind/blob/73825c9bf6370dedd27b5c8fb846803f04280c42/.github/workflows/ci.yaml#L271-L277) to run `pnpm pack` for the adapter, core and runtime from the same checkout. Put `adapter.tgz`, `core.tgz` and `runtime.tgz` in the app root. Add `"@stayingupwind/adapter": "file:./adapter.tgz"` to `devDependencies` in `package.json`. Set the following overrides in `pnpm-workspace.yaml` and run `pnpm install` to update the lockfile.

```yaml
overrides:
  '@stayingupwind/core': file:./core.tgz
  '@stayingupwind/runtime': file:./runtime.tgz
```

```js
// adapter.mjs
import { createAdapter } from '@stayingupwind/adapter';
import phinbel from 'phinbel/upwind';

export default createAdapter({ plugins: [phinbel()] });
```

Point Next.js at this file, then run `pnpm exec next build` or `pnpm exec next build --webpack`.

```js
// next.config.mjs
import { createRequire } from 'node:module';

export default {
  adapterPath: createRequire(import.meta.url).resolve('./adapter.mjs'),
};
```

**Migration.** Replace `withPhinbel(upwind, options)` or `phinbel(options)(upwind)` with `phinbel(options)` in the plugin array. The `phinbel/upwind/adapter` entry has been removed. Keep any other adapter options on `createAdapter`.

Upwind runs plugin hooks in registration order. Phinbel only changes dependency resolution for Cloudflare production server builds. It leaves development, browser bundles and Node targets alone. By default it reads the optional `phinbel.config.ts` and resolves replacements in Upwind's `projectDir` (for example, `apps/web` for `pnpm exec next build apps/web`). Inline options such as `phinbel({ mode: 'strict' })` take precedence.

Both Next.js bundlers preserve package entries marked with `'use client'` so that React can identify Client Components. During App Router server rendering, Phinbel also leaves the dependencies of Client Components unchanged so they match the browser bundle. A Server Component can still use the replacement for the same import. webpack identifies this boundary by the SSR layer. Turbopack uses Next.js’s `server-only` marker for the current module graph. Keep Next.js’s default mapping for this marker. This distinction does not cover shared Pages Router page code. When Cache Components is enabled, the Turbopack loader also recognizes package roots selected by the `next-js` export condition. For extensionless package entries the loader follows the default Next.js extension order or the project’s `turbopack.resolveExtensions`. Replacement modules still use Worker conditions and extension order.

Turbopack uses a loader for selected package entry files in `node_modules`. Overrides there require a resolvable JavaScript or TypeScript package root, including JSX or TSX. A project override takes precedence over Upwind's default externalization. Remove the package from `serverExternalPackages` in your app or any earlier plugin before overriding it. The loader recognizes React Server and Edge runtime entries and forwards the original entry’s ESM or CommonJS exports. Direct imports of the same physical entry share the rewrite. For an externalized parent, add the parent to Next's `transpilePackages` so the bundler can see its dependencies. A strict check cannot inspect externalized code or arbitrary computed imports.

**Next.js 16.5.3 and Edge routes.** We test the Edge runtime with the App Router on Turbopack and a Pages Router API route on webpack. In a minimal App Router project containing only route handlers, `pnpm exec next build --webpack` can fail to collect Edge route data because the client reference manifest is missing. We reproduced this with Next.js alone. Use Turbopack for that configuration.

## Development

```sh
pnpm install --frozen-lockfile
pnpm run format
pnpm run test
pnpm run test:upwind
```

The suite exercises seven bundler integrations and runs real CLI and Cloudflare Vite bundles in local workerd through Miniflare. The additional Upwind suite runs production Next.js builds with Turbopack and webpack. CI enables both. No Cloudflare credentials or deployment are required.

See [Contributing](CONTRIBUTING.md) for rule tests, workflow SHA pins and [releases](CONTRIBUTING.md#releasing-phinbel). Report vulnerabilities
privately as described in the [security policy](SECURITY.md).

## License

Copyright 2026 Arkor and Contributors. Choose either the [MIT License](LICENSE-MIT) or the
[Apache License, Version 2.0](LICENSE-APACHE). See [NOTICE](NOTICE) for attribution and trademarks.

<sub>Made by <a href="https://www.arkor.dev/">Arkor</a> and contributors</sub>
