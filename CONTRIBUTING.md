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

The Next.js integration tests use the published `@stayingupwind/adapter@0.11.0`, the first
version with config plugins. The adapter is an optional peer and a pinned development dependency.
Keep the tests on the minimum supported version. CI typechecks a separate app against the packed
Phinbel plugin and the installed adapter's public types.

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
   For runtime built-ins without a package version, test the adapter against Node in both
   directions and verify that a plain Worker can load the bundle. The [zlib suite](test/zlib.test.mjs)
   also checks native resolution, aliases, disabled imports and explicit externals.
   For ZIP and iterable streams, run the [ZIP](test/zip.test.mjs) and
   [iterator](test/iter.test.mjs) suites on Node 24 and Node 26. The ZIP suite
   uses a Node 26 archive fixture on all runners and tests the native reader
   directly when available. Verify that `nodejs_compat` bundles keep workerd's
   functions and do not include the corresponding portable implementations.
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

## Releasing Phinbel

The [Release workflow](.github/workflows/release.yaml) uses GitHub-hosted runners. Every
version, including the first, ships with [npm provenance](https://docs.npmjs.com/generating-provenance-statements/).
pnpm builds, tests, packs and produces the production SBOMs without publishing permissions.
Only the `publish` job can request an OIDC token. It never checks out code or installs project
dependencies. It uploads the verified tarball with package scripts disabled, using pnpm 12.18.0
for initial registration and the npm CLI for subsequent releases.

### First publication

[npm requires a registered name](https://docs.npmjs.com/cli/v12/commands/npm-trust/) before
it accepts a Trusted Publisher. The signed tag `v0.1.0` remains in the repository, but npm
never accepted that upload. Leave the tag in place. The first publication targets
`phinbel@0.1.1` and follows [Upwind's initial registration](https://github.com/arkorlab/upwind/blob/v0.2.0/.github/workflows/publish.yaml#L193-L231).
A temporary token authorizes registration while GitHub Actions OIDC signs the provenance.

1. Check the GitHub environment `release` in `arkorlab/phinbel`. Require a release maintainer's
   approval and limit deployment to tags matching `v*`. The workflow checks for required reviewers
   before it can reference an environment that GitHub might otherwise create without protection.
   Restrict creation and changes of release tags to maintainers. Review changes to the workflow
   and [OpenPGP signer list](.github/release-signers.asc) on the default branch.
2. Push the signed tag `v0.1.1` as described below. For an unregistered name this only prepares and
   tests the artifact. Confirm the name is available and inspect the build before proceeding.
3. In npm, [create a short-lived granular access token](https://docs.npmjs.com/creating-and-viewing-access-tokens/)
   for the publishing account. Under **Packages and scopes**, select **Read and write (publish and stage)**
   and **All Packages** because the new unscoped name cannot be selected yet. Enable **Bypass 2FA**
   for this noninteractive publish. Leave **Organizations** at **No access**. Store the token only
   as the `NPM_BOOTSTRAP_TOKEN` secret in the protected `release` environment. Never put its value in
   a workflow input, issue or commit.
4. Start the workflow on the signed tag itself, check the commit and approve the environment.

   ```sh
   gh workflow run release.yaml --ref v0.1.1 -f tag=v0.1.1 -f dry-run=false -f bootstrap=true
   ```

   Only the initial registration step receives the token, after the workflow rechecks that
   the name is unregistered. It runs `npm whoami` without printing the account name. If the
   check succeeds, `pnpm publish --provenance` uploads the verified tarball. The account
   check alone cannot confirm permission to publish a new package.

5. As soon as npm accepts the upload, revoke the token and delete the environment secret, even
   if a subsequent check fails. Confirm the provenance and review the GitHub draft. Remove the
   temporary bootstrap input and step in a follow-up pull request after registration.

### Trusted Publishing

Before the next release, a package owner with 2FA and npm 11.15 or later should set up
[npm Trusted Publishing](https://docs.npmjs.com/trusted-publishers/) for GitHub Actions in the
package settings or run

```sh
npm trust github phinbel --repository arkorlab/phinbel --file release.yaml --environment release --allow-publish
npm trust list phinbel
```

Use the exact filename and environment above. Complete the first trusted publish within two
days of configuration. If the grant expires, recreate it before trying again. Disable traditional
token publishing in the package settings. After `0.1.1`, the workflow also requires npm to
identify GitHub as the trusted publisher before it creates the draft.

### Release a version

1. Merge the version change and wait for CI on the default branch. Use the exact SemVer
   in `package.json`, without build metadata. Stable releases use `latest`, prereleases use `next`.
2. On the reviewed commit, sign an annotated tag using a key in the signer list. Pushing the
   tag starts the release. For example, for version `0.1.1` run

   ```sh
   git tag -s v0.1.1 -m 'Phinbel 0.1.1'
   git verify-tag v0.1.1
   git push origin refs/tags/v0.1.1
   ```

3. Confirm the signed commit and the build artifact before approving the `release` environment.
   Check the resulting GitHub draft and publish it when ready. It includes the npm tarball,
   CycloneDX and SPDX SBOMs, SHA-512 checksums and generated release notes. Before creating the
   draft, the workflow checks the tarball's integrity and served bytes and verifies that the
   provenance names the expected workflow, tag and commit.

To rehearse an existing signed tag, run the workflow manually with `dry-run` enabled (the
default). This skips publication, approvals and drafting. Try the verification and packaging
steps locally with `bash .github/scripts/test-release.sh`, then `pnpm test` and
`RUNNER_TEMP="$(mktemp -d)" GITHUB_OUTPUT=/dev/null bash .github/scripts/pack.sh` on Linux.

For a retry after a partial publication, rerun the failed jobs or dispatch from the same tag
with the same `tag` input and `dry-run` disabled. Existing npm versions must match the artifact
and provenance checks. Review any existing GitHub draft before retrying. The workflow does not
overwrite drafts or published releases.

## Code of conduct

Be kind, assume good faith and keep disagreement technical. Harassment, exclusionary behaviour and
personal attacks have no place in this project.

## License

By opening a pull request you agree to license your contribution under [MIT](LICENSE-MIT) or
[Apache 2.0](LICENSE-APACHE), at the recipient's option. Pass along [NOTICE](NOTICE) as required
by the Apache license. This agreement covers these two licenses only.
