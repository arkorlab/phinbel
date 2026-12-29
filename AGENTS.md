# Working on Phinbel

See [CONTRIBUTING.md](CONTRIBUTING.md) for setup, tests and pull requests.

- `src/registry.ts` defines and validates portable rule data. `src/core.ts` owns compatibility decisions. Match the version and entry selected for each
  importer. Keep automatic rules independent of any single bundler.
- `src/index.ts` integrates unplugin with the host resolver. Preserve external modules, unrelated
  subpaths and client builds. The CLI in `src/cli.ts` uses the esbuild plugin.
- `src/upwind.ts` returns an Upwind plugin. Only change dependency resolution in
  `modifyConfig`. Upwind owns the Next.js adapter and build completion.
  Turbopack calls `src/upwind-loader.cts` on already resolved entries.
- Use pnpm 12.18.0 and install dependencies with `pnpm install --frozen-lockfile`.
- Run `pnpm run build` before a focused `node --test test/<name>.test.mjs` because tests import
  built files. Run `pnpm run test:upwind` for changes to the plugin or loader.
- Keep the workflow's full action SHAs and `.github/workflows/actions.lock` in sync. Update
  both READMEs when changing the public API.
- `release.yaml` is bound to the npm trusted publisher. Keep the OIDC job free of checkouts,
  package scripts and long-lived tokens. Only the initial registration step can use a temporary
  credential. Test tag verification with `bash .github/scripts/test-release.sh`.
