# Contributing to Phinbel

Reports from applications are especially useful. A dependency may load a native addon only when a
Worker handles a request, even when the build passed.

## Reporting a problem

[Open an issue](https://github.com/arkorlab/phinbel/issues/new) with the package and version, your
bundler, and what happened during the build or on the first request. A small reproduction, the
import chain from `pnpm exec phinbel check --json`, and the Workers compatibility date and flags
help us reproduce the problem. Remove private paths and secrets from reports. For a vulnerability, follow
[SECURITY.md](SECURITY.md).

## Local setup

Use Node.js 24.10 or newer and pnpm 12.18.0. From the repository root, run

```sh
pnpm install --frozen-lockfile
pnpm run format
pnpm run test
pnpm run test:upwind
```

`pnpm run test` compiles TypeScript and runs the resolver, bundler, CLI, local workerd and adapter
tests. `pnpm run test:upwind` also runs production Next.js builds with Turbopack and webpack.
These tests need no Cloudflare account.

For a focused test, run `pnpm run build` first, then `node --test test/<name>.test.mjs`.
Run `pnpm run format:write` to apply the formatter and `pnpm pack` to try a local build in
another application.

Run `pnpm run test:releases` when widening the version list. This optional test uses
`npm pack --ignore-scripts` to download the registered releases from npm. It checks their published
entry points and source files, then exercises representative APIs in workerd. Entries that need
no Node APIs run without `nodejs_compat`. Keep the npm CLI available for this test. It uses the
npm cache and needs registry access on a cold cache.

Until Upwind publishes [its plugin API](https://github.com/arkorlab/upwind/pull/955), the
`upwind-source` dev dependency pins the upstream workspace by commit. TypeScript checks the
adapter's public declarations and [the test fixture](test/upwind-host.mjs) runs its source from
that same revision. The snapshot still identifies itself as 0.10.0, so the optional peer range
allows that version for local builds. The npm release with that version predates plugins.
When switching to a published adapter, raise the minimum peer version and remove the path mapping,
temporary workspace setup and dev dependencies used only by that fixture.

## Adding a fallback

1. Reproduce the failure with a pinned package version. Show where the package selects its native
   implementation and which JavaScript entry can provide the same API in a Worker.
2. Register the exact package, releases, entry and runtime requirements in [src/rules.ts](src/rules.ts).
   Prefer a bundled implementation. Pin compatible packages in `dependencies` and put adapters in
   [src/adapters](src/adapters). Keep selection in [src/core.ts](src/core.ts). If callers need to
   change how they use the API, document an explicit override.
   When the public API can stay in place, register the affected files in `sourceRules` and
   limit the edits in [src/source-rules.ts](src/source-rules.ts) to those files. Test the
   published sources and all affected entry points in [the release suite](test/releases.mjs).
3. Exercise the replacement in [the local Worker](test/worker.test.mjs). Cover a transitive import
   and cases where the resolver must leave a different version, entry or excluded package alone.
   Add a representative API check to [the release test](test/release-worker.mjs).
4. Update the English and Japanese READMEs. Include the reproduction and tests in the pull request.
   Call out any changes to the CLI JSON format or resolution precedence.

## GitHub Actions

Keep each action pinned to the upstream release's full commit SHA with the version in a trailing
comment. Confirm the tag and commit upstream before accepting a dependency update. To regenerate
the lockfile, use [gh-actions-lock](https://github.com/github/gh-actions-lock).

```sh
gh extension install github/gh-actions-lock --pin v0.4.1
gh actions-lock --no-interactive --no-narrow
gh actions-lock --verify
```

The tool may rewrite a SHA as its version tag when a version comment is present. If that happens,
keep the SHA, temporarily remove the version comment, regenerate, then restore the comment. Review the workflow and lockfile together. CI checks the direct references as well
as the lockfile.

## Code of conduct

Be kind, assume good faith and keep disagreement technical. Harassment, exclusionary behaviour and
personal attacks have no place in this project.

## License

By opening a pull request you agree to license your contribution under [MIT](LICENSE-MIT) or
[Apache 2.0](LICENSE-APACHE), at the recipient's option. Pass along [NOTICE](NOTICE) as required
by the Apache license. This agreement covers these two licenses only.
