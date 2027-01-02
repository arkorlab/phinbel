# Phinbel

Build npm dependencies for Cloudflare Workers, including the ones imported by other packages.

Some libraries choose between a native addon and JavaScript at runtime. When a bundler cannot follow that choice, a Worker may build successfully and fail on its first request. Phinbel selects a tested implementation when the bundler resolves or loads a module. It leaves the installed files untouched.

**Phin** comes from Oddphin, Arkor’s mascot. **Phinbel** combines Phin and Babel.

[日本語](README.ja.md) · [Worker APIs and limits](docs/workers.md) · [Built-in rules](#built-in-rules) · [Compatibility registry](#compatibility-registry) · [Next.js with Upwind](#nextjs-with-upwind) · [CLI](#cli)

## Install Phinbel

Use Node.js 24.10 or newer. For the adapters in [the Worker guide](docs/workers.md), use the source build below. An npm release of the same version may predate these changes. To install [the published version from npm](https://www.npmjs.com/package/phinbel), run the following command in your app.

```sh
pnpm add -D phinbel
```

Keep optional dependencies enabled when installing Phinbel. It uses the platform-specific Oxc parser for Next.js, static `cloudflare.config.ts` detection and some Worker source rewrites. The native binding stays out of the Worker bundle.

### Try the source build

To build the current checkout, run these commands with pnpm 12.18.0 at the repository root. `pnpm pack` runs `pnpm run build` automatically.

```sh
pnpm install --frozen-lockfile
pnpm pack --out phinbel-local.tgz
```

In your application, replace `/path/to/phinbel` with the path to your Phinbel checkout and run the following command.

```sh
pnpm add -D --ignore-scripts "/path/to/phinbel/phinbel-local.tgz"
```

This skips install scripts for this command. On supported platforms, esbuild loads its binary from an optional dependency without running its install script. The app still needs its dependencies installed. Phinbel never installs replacements or changes the lockfile at build time.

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

Use ES module output for native `node:` imports. With Rollup or Rolldown, use `output.format: 'es'`. For an IIFE that only needs portable APIs, set `nodeCompat: false` before bundling. Rollup and Rolldown select the output format after resolving imports. When esbuild or Vite can identify IIFE output, Phinbel selects portable adapters even if you explicitly enable Node compatibility. When the project configuration identifies a v1 Worker, webpack, Rspack and Rsbuild also use portable adapters, even with `nodeCompat: true`. These Workers lack `process.getBuiltinModule`.

## Built-in rules

Use `phinbel()` or `phinbel build` with the original imports. No configuration file, overrides or `phinbel add` step is needed. Phinbel can select a file **bundled** with the original package, switch to a compatible **package** installed with Phinbel, or use a shipped **adapter** to preserve the caller’s API. For example, the `@node-rs/crc32` adapter converts signed results from `crc-32` to unsigned checksums and accepts the previous checksum as a seed.

The tables show the first and last verified releases. Phinbel matches each importer’s actual package name, **exact version** and selected file against [the registry](src/rules.ts). It leaves unlisted versions, unrelated subpaths and already selected fallbacks alone. To inspect the individual entries for a library, run

```sh
node --input-type=module -e "import { rules } from 'phinbel/core'; console.table(rules.filter(r => r.name === 'nanoid'))"
```

| Package                       | Tested releases         | Strategy | Target or API                    |
| ----------------------------- | ----------------------- | -------- | -------------------------------- |
| `crc-native`                  | 1.0.0–1.1.9             | Package  | `crc-universal/fallback.js`      |
| `@node-rs/crc32`              | 0.1.1–1.10.8            | Adapter  | `crc32, crc32c`                  |
| `buffer-crc32`                | 0.2.11–1.0.0            | Adapter  | `crc32`, `signed`, `unsigned`    |
| `@mongodb-js/zstd`            | 1.0.0–8.0.0             | Adapter  | `compress`, `decompress`         |
| `sse4_crc32`                  | 1.0.0–7.0.0             | Adapter  | `calculate, CRC32 / fromStream`  |
| `utf-8-validate`              | 1.0.0–1.2.2             | Adapter  | `Validation.isValidUTF8`         |
| `safe-buffer`                 | 5.0.0–5.2.1             | Adapter  | `Buffer.from`, `Buffer.alloc`    |
| `buffer-from`                 | 1.0.0–1.1.2             | Adapter  | `bufferFrom`                     |
| `atob`                        | 2.0.0–2.1.2             | Adapter  | `atob`                           |
| `btoa`                        | 1.1.1–1.2.1             | Adapter  | `btoa`                           |
| `base64url`                   | 2.0.0–3.0.1             | Adapter  | `base64url()`, `toBuffer`        |
| `base64-url`                  | 2.0.0–3.0.1             | Adapter  | `encode`, `decode`, `escape`     |
| `@aws-sdk/util-buffer-from`   | 0.1.0-preview.1–3.374.0 | Adapter  | `fromArrayBuffer`, `fromString`  |
| `@aws-sdk/util-utf8-node`     | 0.1.0-preview.1–3.259.0 | Adapter  | `UTF-8`                          |
| `@aws-sdk/util-base64-node`   | 0.1.0-preview.1–3.209.0 | Adapter  | `Base64`                         |
| `@aws-sdk/util-utf8`          | 3.215.0–3.374.0         | Adapter  | `UTF-8`                          |
| `@aws-sdk/util-base64`        | 3.202.0–3.374.0         | Adapter  | `Base64`                         |
| `@smithy/util-buffer-from`    | 1.0.0–4.5.2             | Adapter  | `fromArrayBuffer`, `fromString`  |
| `@smithy/uuid`                | 1.0.0–1.4.2             | Adapter  | `v4()`                           |
| `@smithy/util-utf8`           | 1.0.0–4.5.2             | Adapter  | `UTF-8`                          |
| `@smithy/util-base64`         | 1.0.0–4.6.2             | Adapter  | `Base64`                         |
| `fast-crc32c`                 | 0.1.0–2.0.0             | Bundled  | `crc32c.js / impls/js_crc32c.js` |
| `@chainsafe/fast-crc32c`      | 3.0.0–4.2.0             | Bundled  | `impls/js_crc32c.js`             |
| `@owncoral/fast-crc32c`       | 2.0.0                   | Bundled  | `impls/js_crc32c.js`             |
| `bufferutil`                  | 1.0.0–4.3.0             | Bundled  | `fallback.js`                    |
| `@audc/bufferutil`            | 4.1.0-ac.1–4.1.0-ac.2   | Bundled  | `fallback.js`                    |
| `utf-8-validate`              | 2.0.0–6.2.0             | Bundled  | `fallback.js`                    |
| `crc-universal`               | 1.0.0–1.0.5             | Bundled  | `browser.js / fallback.js`       |
| `crc32-universal`             | 1.0.1                   | Bundled  | `crc32.js`                       |
| `keccak`                      | 1.0.0–3.0.4             | Bundled  | `js.js`                          |
| `bigint-buffer`               | 0.1.0–1.1.5             | Adapter  | `Buffer`                         |
| `@trufflesuite/bigint-buffer` | 1.1.6–1.1.10            | Adapter  | `Buffer`                         |
| `@vekexasia/bigint-buffer2`   | 1.0.0–1.1.1             | Adapter  | `Uint8Array`                     |
| `uuid`                        | 1.4.0–3.4.0             | Adapter  | `uuid()`, `v1`, `v4`             |
| `uuid`                        | 7.0.0-beta.0–14.0.3     | Bundled  | `Web Crypto`                     |
| `ulid`                        | 3.0.0–3.0.2             | Bundled  | `dist/browser`                   |
| `ulidx`                       | 2.0.0–2.4.1             | Bundled  | `dist/browser`                   |
| `uncrypto`                    | 0.1.2–0.1.3             | Bundled  | `Web Crypto`                     |
| `randombytes`                 | 1.0.0–2.1.0             | Adapter  | `randomBytes(size[, callback])`  |
| `randomfill`                  | 1.0.0–1.0.4             | Adapter  | `randomFill`, `randomFillSync`   |
| `random-bytes`                | 1.0.0                   | Adapter  | `randomBytes()`, `.sync`         |
| `uid-safe`                    | 2.0.0–2.1.5             | Adapter  | `uid()`, `.sync`                 |
| `secure-random`               | 1.0.0–1.1.2             | Adapter  | `Array`, `Uint8Array`, `Buffer`  |
| `@lukeed/csprng`              | 1.0.0–1.1.0             | Adapter  | `random(size)` → `Buffer`        |
| `get-random-values`           | 1.0.0–5.0.1             | Adapter  | `crypto.getRandomValues`         |
| `nanoid`                      | 0.1.0–2.1.11            | Adapter  | `nanoid(size)`                   |
| `nanoid`                      | 3.0.0–5.1.7             | Adapter  | Entry-specific generators        |
| `nanoid`                      | 3.1.17–6.0.2            | Bundled  | `Web Crypto`                     |

- The Node entries of `@lukeed/csprng`, plus `bigint-buffer` and its Truffle fork, return a `Buffer`. Phinbel uses the runtime’s `Buffer` when present and a local shim otherwise. It leaves the browser entry of `@lukeed/csprng` unchanged.
- `buffer-from` copies the selected bytes. The AWS SDK and Smithy `fromArrayBuffer` helpers return a view over the original memory. `base64url` keeps its callable API. In `base64-url` 3, `decodeStrict` rejects padding and nonzero unused bits.
- `randombytes` returns a `Buffer` synchronously when called without a callback. `random-bytes` and `uid-safe` return a Promise in that case and expose `.sync()` for synchronous use. `randomfill` writes only the requested range. Large requests are split to fit the Web Crypto quota.
- `@mongodb-js/zstd` works without `nodejs_compat`. Both `compress` and `decompress` return a `Promise<Buffer>`. The JS codec processes the entire input on the Worker thread. Bound the input and decompressed sizes. Compressed bytes and error details can differ from the native addon.
- `uuid` 1–3 keeps the callable root, `uuid('binary')`, output arrays and offsets. Versions 1–2 also expose `parse` and `unparse`. Direct subpaths such as `uuid/v4` remain outside the rule.
- `buffer-crc32` 1.0.0-RC1 through RC5 and RC7 through RC9 ship the same CommonJS and ES module entries as 1.0.0. They work without a global `Buffer`.
- Fixed-width BigInt conversions keep the low bytes. `bigint-buffer` and its Truffle fork use the magnitude and `@vekexasia/bigint-buffer2` uses two’s complement.
- `sse4_crc32` runs in software. Versions 1–5 expose the incremental `CRC32` class and 6–7 provide `fromStream`. For Worker ESM bundles, the adapter imports `Writable` from `node:stream` statically, including when the host marks that module external. When the output cannot load native streams, Phinbel uses the bundled `Writable` for the sink. Keep Node compatibility enabled for the source stream. In 6–7, `calculate()` returns zero. Omit the seed or pass a number. An explicit `undefined` or `null` seed throws a `TypeError`.
- AWS SDK and Smithy adapters preserve each version’s Base64 padding checks and string input support. The browser UTF-8 decoder strips a leading byte order mark (BOM). The Node.js decoder preserves it. The bundler’s browser mappings and export conditions select the decoder. With esbuild’s default browser resolution, an import and a `require()` of the same dual-entry package can share the CommonJS decoder. Phinbel preserves that choice for each installed copy. For Smithy 4.3+, `toUint8Array` preserves the input byte array starting with `@smithy/core` 3.27.0. Strict versions reject malformed padding such as `YQ==Zg==` even when the package’s browser decoder accepts it. Pass bytes to versions without the string overload.
- `nanoid` 0–2 keeps its callable CommonJS API, default lengths and URL alphabet. Through 5.1.7, `customRandom` preserves the selected entry’s batch size. For example, 10 digits from a 10-character alphabet request 24 bytes on the Node entry and 25 in the browser. Before 3.3 the generator size is fixed at creation. Each Web Crypto call is limited to 65,536 bytes.
- Enable `nodejs_compat` to provide global `Buffer` for the three `fast-crc32c` packages, `bufferutil` 1–2, `utf-8-validate` 2–3 and `keccak`. `keccak` also needs Node built-ins used by `readable-stream` and `sse4_crc32` 6–7 needs `node:stream`. We test with compatibility date 2025-10-01. A v1-only Worker can import `node:stream` but has no global `Buffer`. See [Worker detection](#worker-detection).

### Running libraries inside a Worker

`bcrypt` 6.0.0 uses a JS binding, `better-sqlite3` 12.11.1 and 13.2.0 use SQLite in memory or in request-local files, and `sharp` 0.35.6 supports a subset of the PNG, JPEG, static WebP and raw pixel pipeline. Other versions of those three packages still trigger a review finding. Unknown packages pass through.

The [Worker guide](docs/workers.md) covers these and other adapters, including JS compilers, Wasm, local tasks, files, images, documents and media. It explains how to package binary modules with Wrangler and how to test a real operation. Check the entry selected for each importer with `phinbel check --json`. A successful check cannot establish full API support.

- The CLI can emit **multiple files**. Keep the emitted `.wasm` files next to the entry and deploy them as compiled Wasm. Use a clean output directory.
- Only run trusted templates, modules, job scripts and commands. They share the Worker's privileges and CPU. There is no shell, subprocess, thread isolation or durable local disk.
- `pidusage` produces an unsupported finding. Workers cannot report host process statistics. The Sentry profiling integration can be constructed with sampling disabled.

### Older package entry points

When a bundler cannot resolve the package root, Phinbel checks the importing package’s own copy and the exact published metadata. It can recover these published entries.

- `bigint-buffer` 0.1.0–0.1.3 has an invalid browser mapping. Version 0.1.1 ships only the shared `build/src/index.js`.
- `nanoid` 3.1.14 mixes conditions and subpaths in `exports`. Phinbel checks its browser entry.
- `@mongodb-js/zstd` 2.0.0-alpha.0 points to a missing main file. Phinbel checks `lib/index.js`. The verified prereleases include 2.0.0-alpha.0–3, 3.0.0-alpha and 8.0.0-alpha.
- `@aws-sdk/util-utf8-node`, `@aws-sdk/util-base64-node` and `@aws-sdk/util-buffer-from` 1.0.0-gamma.2–4 omit the ESM file.
- `node-liblzma` 2.0.0 and 2.0.3 omit a `require()` export. In 0.4.1-rc6–rc8, 0.4.2–0.4.5, 0.4.5-1, 1.0.1, 1.0.2, 1.1.4 and 1.1.5, the published archive lacks the generated JavaScript entry. If that entry is still missing after installation, Phinbel supplies a compatible XZ API for the bare package import. It leaves installed wrappers and subpaths in place. The package itself must be installed. If its native build fails, you can install it with scripts disabled in a Worker-only project.

Recovery requires the matching registry rule. Exclusions, explicit overrides and successful host resolution keep their usual precedence. Audit mode leaves failed imports unresolved.

With only the `workerd` condition, Vite SSR and Rollup may be unable to resolve `crypto-random-string@5.0.0`. Phinbel then uses that release’s own `browser.js` and preserves the asynchronous API. Other packages keep their original export conditions. When Phinbel recovers a verified entry, Rollup omits the matching `node-resolve` warning about `exports`. Unresolved imports and unrelated plugin warnings still reach your logger.

The 1.0.0 releases of these three Smithy utilities contain `workspace:^` dependencies that can stop installation before Phinbel runs. Prefer 1.0.1 or later. If you need 1.0.0, the following scoped overrides work in `pnpm-workspace.yaml`.

```yaml
overrides:
  '@smithy/util-base64@1.0.0>@smithy/util-buffer-from': '1.0.1'
  '@smithy/util-utf8@1.0.0>@smithy/util-buffer-from': '1.0.1'
  '@smithy/util-buffer-from@1.0.0>@smithy/is-array-buffer': '1.0.1'
```

### Node.js built-ins on Workers

The adapters in this section require Phinbel 0.2.0 or later.

Keep the usual Node imports. The CLI and plugins recognize the names below with and without `node:`, including CommonJS calls and literal dynamic imports. No `phinbel add` or project overrides are needed. Each row can be selected independently in `registry.builtins` using its `node:` name.

| Module                   | Worker support                                                                                                                                                                                                                                          |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `node:buffer`            | `Buffer.copyBytesFrom(view, offset, length)` copies elements from the selected view. `Buffer.stringLength(bytes, encoding)` counts decoded UTF-16 units. `isLatin1(string)` checks for code units up to U+00FF. `Blob.textStream()` streams UTF-8 text. |
| `node:fs`                | Exclusive temporary files, Blob snapshots and buffered writes with `Utf8Stream`.                                                                                                                                                                        |
| `node:fs/promises`       | Asynchronous `mkstemp` and streaming `FileHandle.readLines()`. Also available through `fs.promises`.                                                                                                                                                    |
| `node:stream/web`        | Worker Web Streams and `ReadableStreamTee(stream, cloneForBranch2)`.                                                                                                                                                                                    |
| `node:util`              | `parseArgs` with tokens and negative boolean flags, `isPartialDeepStrictEqual`, `markPromiseAsHandled`, `debounce` and `throttle`. Both timing helpers support cancellation and expose pending calls.                                                   |
| `node:module`            | Built-in names and checks, `Module` metadata, `createRequire().resolve()` for built-ins, `findPackageJSON`, `SourceMap.findEntry()` and `findOrigin()`, and `stripTypeScriptTypes` in strip mode.                                                       |
| `node:readline`          | `createInterface`, line events, async iteration, prompts, callback questions, pause/resume, history, common keypresses and ANSI cursor helpers.                                                                                                         |
| `node:readline/promises` | Promise-based questions and `Readline` cursor commands with `commit()` and `rollback()`. Also available as `readline.promises`.                                                                                                                         |

For example, count lines in a streaming request body. The Worker adapter also accepts Web streams and iterables of strings or byte chunks.

```js
import { createInterface } from 'node:readline';

export default {
  async fetch(request) {
    if (!request.body) return new Response('Missing body', { status: 400 });
    const lines = createInterface({ input: request.body, crlfDelay: Infinity });
    let count = 0;
    for await (const line of lines) count++;
    return Response.json({ count });
  },
};
```

- Buffer and both readline entries work on plain Workers. Import `Buffer` from the module to use its extra statics. Phinbel leaves globals untouched. It uses host buffers and events when available, with bundled implementations for plain Workers. Transcoding and blob URL lookup depend on runtime support. Workers have no system terminal. Terminal editing and key handling cover common sequences.
- The utility and module additions require `nodejs_compat`. Phinbel keeps the host implementations and fills gaps such as workerd's throwing `parseArgs` stub. Set `nodeCompat: false` to leave these modules and both filesystem entries to the host resolver. On Next.js Edge routes, Upwind only enables these four adapters with `nodeCompat: true`. Use named imports to omit unused code, especially the argument and TypeScript parsers.
- `createRequire` delegates loading to workerd. Dynamic requests see the runtime modules. `findPackageJSON` searches real files in the Worker virtual filesystem, including `node_modules` directories present there. Bundling does not add package manifests to that filesystem. Source maps can be queried from a supplied payload. Workers do not provide a registry of loaded maps, arbitrary disk module loading or Node loader hooks.
- Type stripping uses the project's Babel parser and preserves positions for erasable annotations. The adapter rejects TypeScript constructs that need runtime transforms, including enums and constructor parameter properties. Parsing and diagnostics can differ from Node. Stripping types does not execute code.

### Temporary files, Blob text and Web Streams

The filesystem adapters use the [Worker virtual filesystem](https://developers.cloudflare.com/workers/runtime-apis/nodejs/fs/). Use `nodejs_compat` with a compatibility date of `2025-09-15` or later, or enable the filesystem on an earlier Node-compatible Worker with `enable_nodejs_fs_module`. The CLI and esbuild with the `workerd` condition check the detected Worker date and filesystem flags, including `disable_nodejs_fs_module`. Phinbel leaves the Worker configuration and existing operations such as `glob` and `mkdtempDisposable` untouched.

For example, write a file in `/tmp` and read it back one line at a time. Set `start: 0` to read from the beginning after writing. The response is `["one","two"]`.

```js
import { mkstemp, unlink } from 'node:fs/promises';

export default {
  async fetch() {
    const { path, handle } = await mkstemp('/tmp/lines-');
    try {
      await handle.writeFile('one\r\ntwo\n');
      const lines = [];
      for await (const line of handle.readLines({ start: 0, autoClose: false })) {
        lines.push(line);
      }
      return Response.json(lines);
    } finally {
      await handle.close();
      await unlink(path);
    }
  },
};
```

- `fs.mkstemp(prefix[, options], callback)` and `fs.mkstempSync()` return a path and an open descriptor as `{ path, fd }`. `fs.promises.mkstemp()` and `node:fs/promises` provide `{ path, handle }`. Use a string, Buffer or file URL prefix. The adapter appends six random characters and opens the file exclusively for reading and writing. It requests mode `0600`. Worker storage is request-scoped and does not enforce POSIX mode bits. Close the descriptor or handle and unlink the file when done.
- `FileHandle.readLines(options)` returns a `readline.Interface` backed by the native read stream. It accepts `encoding`, `start`, inclusive `end`, `highWaterMark` and `signal`. The default is to close the file on completion. Use `autoClose: false` to keep it open.
- Import `Blob` and `File` from `node:buffer` for `blob.textStream()`, including on slices. This returns a readable stream of UTF-8 text. Global constructors and prototypes stay unchanged. `fs.openAsBlob()` returns a promise on success. A missing file or invalid options can throw synchronously, so wrap the call itself in `try`/`catch`. `fs.openAsBlobSync()` returns a Blob directly. Both expose a snapshot on Workers. Later changes to the file do not invalidate the Blob.
- `fs.Utf8Stream` batches strings or byte views for a path or descriptor. It supports `flush()`, `flushSync()`, `reopen()`, `end()` and `destroy()`. If an asynchronous write is in progress, `flushSync()` writes only the queued data, which can reach the file first. Use `flush(callback)` to wait for pending writes. Wait for `close` after `end()` before returning from a request. The Worker filesystem is temporary even after a flush.
- `ReadableStreamTee(stream, true)` clones chunks for the second branch. Omitting the flag uses the runtime's `tee()`. The Web Streams and Blob helpers also work on plain Workers.

### ZIP and compression

Use `node:zlib`, `node:zlib/iter` and `node:stream/iter` in your Worker or in a dependency. Phinbel also recognizes the bare names `zlib`, `zlib/iter` and `stream/iter`. Static imports, literal dynamic imports and CommonJS calls work without an extra installation.

```js
import { bytes, text } from 'node:stream/iter';
import { createZipArchive, ZipBuffer, ZipEntry } from 'node:zlib';

const data = new TextEncoder().encode('hello');
const entry = await ZipEntry.create('note.txt', data);
const archive = await bytes(createZipArchive([entry]));
const note = new ZipBuffer(archive).get('note.txt');
const message = await text(note.contentIterator({ maxSize: 1024 }));
```

The [experimental Node.js ZIP API](https://nodejs.org/docs/latest-v26.x/api/zlib.html#class-zlibzipbuffer) reads and writes single-disk ZIP and ZIP64 archives. It supports store, raw DEFLATE and Zstandard, directory and symbolic link entries, comments and Unix permissions. Use `ZipBuffer` for in-memory edits. `createZipArchiveSync()` yields chunks, while `createZipArchive()` returns a readable stream and accepts single-use `ZipEntry.createStream()` entries. The compression function `unzip()` handles gzip and zlib streams.

- `ZipFile` and `zipFiles()` use the runtime's `node:fs`. Enable `nodejs_compat` with filesystem support (tested with compatibility date `2025-10-01`). A Worker can write files under `/tmp`. In-place edits are not atomic. Use `compact()` to write a fresh archive. In-memory ZIP operations also work without Node compatibility.
- For names, Node prefers a valid Info-ZIP Unicode Path, then UTF-8 if flagged or valid, then CP437. Use `nameBuffer` to access the original bytes when encodings are ambiguous.
- `content()` and `contentSync()` verify CRC-32 by default. Use `maxSize` for untrusted archives. The initial buffer limit is 256 MiB. `getMaxZipContentSize()` and `setMaxZipContentSize()` share a default within the isolate. Iterators require an explicit limit and only finish verification after the last chunk. Treat member names and symlink targets as untrusted paths. Encrypted entries and multi-disk archives are unsupported.

#### Runtime selection

- When native zlib is available, Phinbel keeps workerd's codecs, streams, Buffer and filesystem. It supplies missing ZIP and CRC-32C exports and iterator modules.
- [Worker detection](#worker-detection) checks zlib separately. Native zlib needs Node compatibility and a compatibility date of `2024-09-23` or later, or an earlier date with `nodejs_zlib`. The `no_nodejs_zlib` flag selects the portable codec. From `2026-08-04` workerd enables both Node compatibility modes by default. Phinbel respects their separate opt-outs.
- With `nodeCompat: false` or no indication of Node support, Worker builds use the portable implementation. Upwind targets Edge routes by default and preserves ordinary Node routes. Explicit externals, existing shims and project aliases take priority. Exclusions match exact spellings, for example `exclude: ['node:zlib', 'zlib']`.
- Both implementations expose gzip, zlib-wrapped and raw DEFLATE, automatic `unzip`, Brotli and Zstandard through synchronous functions, callbacks and Transform streams. They include `crc32`, `crc32c`, `codes` and `constants`. Prefer named imports so bundlers can drop unused codecs.
- Portable Brotli stops at the first stream. Zstandard decodes consecutive frames, including skippable frames. Use `info: true` to inspect `engine.bytesWritten` or `rejectGarbageAfterEnd: true` to reject trailing junk. `maxOutputLength` limits convenience methods. For streams, enforce a limit on the output you consume.
- JavaScript compression runs on the Worker thread. Brotli and Zstandard decoders and Zstandard compression buffer input until completion. Explicit Zstandard flushes use uncompressed blocks in a single frame and retain earlier input only when a content checksum is requested. Bound input sizes and use `maxOutputLength` with convenience methods. Compressed bytes can differ from Node's output. For advanced tuning, native flush behavior or mid-stream `params()` changes, use the native path. Workers do not expose private Node handles.

#### Iterable streams

```js
import { from, pull, text } from 'node:stream/iter';
import { compressGzip, decompressGzip } from 'node:zlib/iter';

const input = from(['hello', ' world']);
const message = await text(pull(input, compressGzip(), decompressGzip()));
```

- `node:zlib/iter` adds sync and async compression and decompression transforms for gzip, DEFLATE, Brotli and Zstandard. Synchronous transforms collect the input before producing output.
- `node:stream/iter` adapts [new-streams](https://www.npmjs.com/package/new-streams) for byte sources and consumers, pull pipelines, push and duplex channels, sharing, broadcasting and classic stream bridges. Use `limit` on consumers and `signal` to cancel asynchronous work. The Node APIs are experimental. Batch boundaries and scheduling can differ. Use `budget` to control buffered bytes in push, duplex, broadcast and shared streams. A single write can cross the threshold. The `unbounded` policy allows additional pending asynchronous writes while the buffer is full. Synchronous writes still report backpressure.
- Each module is independently selectable in a registry, for example `{ builtins: ['node:zlib', 'node:stream/iter'] }`. The CLI and `onFinding` report `version: 'builtin'` and a `replacement` path, with no package entry in `resolved`.

### In-package source changes

These rules run with the same `phinbel()` or CLI defaults. Phinbel changes only the listed packages’ verified files in memory. Other uses of `child_process`, `cpu-features` and `node-gyp-build` keep their original resolution.

| Package                | Tested releases | What changes                                                                                                                 |
| ---------------------- | --------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| `safer-buffer`         | 2.0.0–2.1.2     | Keep the package’s restricted Buffer API and omit the private Node string limit lookup.                                      |
| `ulid`                 | 2.0.0–2.4.0     | Read randomness from Web Crypto when `window` is absent. See the table above for version 3.                                  |
| `crypto-random-string` | 1.0.0–5.0.0     | Use Web Crypto in the Node entry and preserve the Promise API in the 5.0.0 browser entry.                                    |
| `bcryptjs`             | 3.0.0–3.0.3     | Keep the built-in Web Crypto path in ESM and UMD builds and omit the optional Node `crypto` import.                          |
| `ssh2`                 | 0.2.1–2.0.0     | Skip native CPU detection and the optional addon. Use the JS protocol implementation and an adapter for the Poly1305 module. |
| `ssh2-streams`         | 0.0.1–0.4.10    | Use public file constants and static helpers in place of runtime code generation.                                            |
| `ssh2-sftp-client`     | 13.0.1          | Read the client version from the package manifest at build time.                                                             |
| `node-liblzma`         | 0.4.1-rc4–5.2.0 | Use a bundled XZ codec and supply the legacy API if a known wrapper is missing.                                              |
| `@upstash/qstash`      | 2.11.0–2.13.0   | Remove computed Node imports such as `import($("fs"))` in the local dev server code, including the shared ESM chunk.         |

- `safe-buffer` and `safer-buffer` use the runtime’s `Buffer` when available and a local shim otherwise. The shim and Phinbel’s own string conversions follow Node.js 26.15. They stop at the first incomplete or invalid hex pair and ignore non-ASCII characters in permissive Base64 and Base64url input. The runtime’s own `Buffer` methods retain their native behavior on malformed input. It supports case-insensitive `base64url` input and unpadded output, preserves a UTF-8 BOM and replaces incomplete UTF-8 sequences like Node. The `safer-buffer` root omits `SlowBuffer`, `allocUnsafe` and `allocUnsafeSlow`. Direct `buffer` and `node:buffer` imports use the separate built-in rule.
- `ulid`, `crypto-random-string` and `bcryptjs` work without `nodejs_compat`. To switch from `bcrypt` to `bcryptjs`, check the APIs your application uses and set an explicit `overrides` entry.
- **SSH** needs `nodejs_compat`. You can construct `ssh2-sftp-client` 13.0.1 directly with `const Client = require('ssh2-sftp-client')` and `new Client()`, or use its ESM default export. The same SSH changes apply when `node-ssh` loads `ssh2`. For `ssh2` 1.0.0–2.0.0, Phinbel adapts the private zlib binding that handles compressed packets. The local Worker test opens SFTP sessions with both `zlib` and delayed `zlib@openssh.com` compression over in-memory streams. The server uses `node:timers` to refresh its keepalive interval after authentication. Worker TCP and crypto support still determine which connections work. Windows agent executables cannot run in a Worker.
- **XZ** supports XZ/LZMA2 buffers, callbacks and streams. The installed Node wrapper requires `nodejs_compat` for `Buffer` and Node streams. The fallback for the 12 missing wrappers also runs on plain Workers, using local Buffer and stream implementations. From 3.0.0, browser, `/inline` and `/wasm` entries support promises and Web Streams without that flag. Browser sync methods still throw. The codec collects the input in memory and emits output on completion. Use it for bounded inputs. A decoder `memlimit` caps both the dictionary and output size. Native threading, custom filter chains, raw WASM pointers and custom WASM loaders are unavailable.
- **QStash** keeps its publishing, verification and Worker dev server health check. For local development, run the QStash server separately. The Worker cannot launch a binary.

`phinbel/core` and `phinbel` export `sourceRules` for these files alongside `rules` for entry replacements. Custom integrations call `createResolver().transform(absoluteFile, code)` on the loaded file. It returns the rewritten source or `undefined` to keep the input. A CLI or `onFinding` report for an in-memory change has `action: "replace"`, the same filename for `importer` and `resolved`, and no `replacement` path. Use the package name in `exclude` to disable its file changes.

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

A custom registry replaces the entire default registry. Omitted sections are empty. To extend the defaults, import `defaultRegistry` from `phinbel/registry` and use `defineRegistry({ ...defaultRegistry, rules: [...defaultRegistry.rules, myRule] })`. You can also import a registry object from a shared package or provide the same data in JSON. `defineRegistry` validates and freezes a copy. The public types are `CompatibilityRule` and `CompatibilityRegistry`.

- Use exact package names, versions and entry paths. Both paths use `/` relative to the same installed package. Paths must be literal, without `./`, `..`, globs or queries. Add `needsBuffer: true` if the implementation requires global `Buffer`. Test custom rules in your Worker.
- `builtins` selects source transformations and runtime adapters by name, for example `["ssh2", "@upstash/qstash", "node:zlib"]`. To keep all shipped integrations, include `...defaultRegistry` as shown above. Shipped package and adapter rules can be copied unchanged, including through JSON.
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

- `check` builds the reachable graph in memory, following replacements, without executing the application. Omit the entry to look for `src/index` or `index` in JS or TS. The JSON report includes findings, one importer trail per finding, warnings and errors. After a failed strict build, the CLI can retry in memory to recover shortest importer trails and findings below rejected modules. It preserves the original errors and warnings and writes no bundle.
- `build` uses esbuild to write an ES module. It leaves Worker APIs and explicit `node:` imports outside the enabled built-in rules for the runtime. For bare built-in names such as `events`, it first checks installed shims and browser mappings. It does not deploy, inject Wrangler polyfills or change your compatibility flags.
- Both accept `--config path/to/file.ts`, `--json` and `--strict`. The flag `--strict` takes precedence over the configured mode for both commands. Exit codes are 0 for success, 1 for a failed check, build or installation and 2 for invalid arguments or configuration.

If Phinbel cannot detect that the Worker lacks Node.js compatibility, set `nodeCompat: false`. The CLI rejects static ES imports of unavailable Node built-ins. A CommonJS `require()` or dynamic `import()` fails only when called, so a dependency can catch the error and load a JavaScript fallback. An unconditional call still fails at runtime.

### Worker detection

If you omit `nodeCompat`, the CLI checks the project directory in this order. It never searches parent directories or runs Cloudflare configuration or scripts for detection.

1. One `wrangler.json`, `wrangler.jsonc` or `wrangler.toml`. Only features available at the top level and in every named environment are used.
2. Statically readable `worker.compatibilityDate` and `worker.compatibilityFlags` in `cloudflare.config.ts`, including configurations using `defineConfig` and `defineWorker`.
3. Direct commands in `package.json` scripts, such as `wrangler deploy --compatibility-date 2025-10-01 --compatibility-flags nodejs_compat`.
4. The workerd header in `worker-configuration.d.ts` or `.cloudflare/types/index.d.ts`. Regenerate types after changing dates or flags.

When Wrangler flags omit the compatibility date, Phinbel uses only what the flags guarantee. For example, `nodejs_compat` enables Node modules, but global `Buffer` depends on the date and the v2 flags. Add `--compatibility-date` to the Wrangler command to make the result explicit.

For example, this `cloudflare.config.ts` supplies both settings without a Wrangler file or a separate Phinbel option.

```ts
// cloudflare.config.ts
import { defineConfig } from 'cf/config';

import * as entrypoint from './src/worker.ts' with { type: 'cf-worker' };

export default defineConfig({
  worker: {
    name: 'example',
    entrypoint,
    compatibilityDate: '2025-10-01',
    compatibilityFlags: ['nodejs_compat'],
  },
});
```

You can also export a named `defineWorker(...)` and reference it as `worker`. Simple factories with a single return work when the date and flags are constant. The CLI leaves flags computed from the current mode undecided.

Vite, esbuild, webpack, Rspack and Rsbuild use detection with the `workerd` condition. Cloudflare Vite prefers `cloudflare.config.ts` and checks each environment’s built-ins. Phinbel uses portable zlib for auxiliary Workers and when the entry Worker’s codec support is uncertain. Rollup and Rolldown use `root` or the working directory.

During automatic detection, the esbuild plugin enables the in-memory metafile to check external `node:` imports that survive tree shaking. You can omit `metafile` from your build options.

With `format: 'esm'` and `splitting: true`, dynamic imports retain the verified named exports of CommonJS adapters and JS fallbacks alongside `default`. For example, you can call `const { compress } = await import('@mongodb-js/zstd')`. This also applies to supported CommonJS roots that use file transforms, such as `ssh2`. Explicit overrides, exclusions and unknown versions keep esbuild’s own interop.

Dynamic or ambiguous configuration prevents fallback to stale types. If the target remains unknown and a dependency needs global `Buffer` or Node built-ins, the CLI warns even in `--strict` mode and does not fail on that uncertainty alone. To specify the target, set `{"nodeCompat":false}` for a plain Worker or `{"nodeCompat":true}` for a compatible Worker in `phinbel.json`. An explicit value always wins. Phinbel leaves Cloudflare settings unchanged.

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

`add` scans all configured overrides except those in `exclude`, even in audit mode. It needs no app entry. It collects package roots such as `@scope/shim` from `@scope/shim/worker` and follows static imports through local JS and TS adapters without running them. For a local directory, it scans the Worker entries for both `import` and `require`. Computed imports are outside this scan. Built-in replacements come with the source package or Phinbel and require no installation step.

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

Use [Upwind 0.11.0](https://github.com/arkorlab/upwind/releases/tag/v0.11.0) or later in the 0.x series with Next.js 16.2 or later in the 16.x series. Upwind is optional for other bundlers. After you [install Phinbel](#install-phinbel) in the Next.js app, add the adapter.

```sh
pnpm add -D @stayingupwind/adapter@0.11.0
```

If you used the preview build, first remove the local `@stayingupwind/core` and `@stayingupwind/runtime` overrides from `pnpm-workspace.yaml`. The command above replaces the adapter's local tarball reference. Keep your existing `plugins: [phinbel()]` configuration.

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

On Turbopack, Phinbel loads `bigint-buffer` and `@trufflesuite/bigint-buffer` without adding them to `transpilePackages`. Some releases extend a missing TypeScript config. Remove these two packages from that list if you encounter a missing `gts/tsconfig-google.json`. Phinbel preserves explicit project entries.

Turbopack uses a loader for selected package entry files in `node_modules`. Overrides there require a resolvable JavaScript or TypeScript package root, including JSX or TSX. A project override takes precedence over Upwind's default externalization. Remove the package from `serverExternalPackages` in your app or any earlier plugin before overriding it. The loader recognizes React Server and Edge runtime entries and forwards the original entry’s ESM or CommonJS exports. Direct imports of the same physical entry share the rewrite. For an externalized parent, add the parent to Next's `transpilePackages` so the bundler can see its dependencies. A strict check cannot inspect externalized code or arbitrary computed imports.

**Next.js 16.5.3 and Edge routes.** If you explicitly select the Edge runtime, use Turbopack. We verified both App Router route handlers and Pages Router API routes in local Workers with Upwind 0.11.0. With webpack we reproduced two issues even without Phinbel.

- In an App Router project containing only route handlers, Next.js alone can fail to collect Edge route data because the client reference manifest is missing.
- A Pages Router Edge API route can build successfully but return HTTP 500 in the generated Worker. This also happened with Upwind and a handler that only returned a constant response.

Standard server routes worked with both bundlers.

## Development

```sh
pnpm install --frozen-lockfile
pnpm run format
pnpm run test
pnpm run test:upwind
```

The suite builds with seven bundlers and runs real CLI and Cloudflare Vite bundles in local workerd through Miniflare. The additional Upwind suite runs production Next.js builds with Turbopack and webpack. CI enables both. No Cloudflare credentials or deployment are required. Run `pnpm run test:releases` separately to test the registered npm archives in workerd.

See [Contributing](CONTRIBUTING.md) for rule tests and workflow SHA pins. Report vulnerabilities
privately as described in the [security policy](SECURITY.md).

## Releases

GitHub Actions tests and packs each signed tag before a maintainer approves publication. Starting with 0.2.0, Phinbel uses npm Trusted Publishing. The workflow verifies the published tarball and its provenance before drafting the GitHub Release. See the [release instructions](CONTRIBUTING.md#releasing-phinbel).

## License

Copyright 2026 Arkor and Contributors. Choose either the [MIT License](LICENSE-MIT) or the
[Apache License, Version 2.0](LICENSE-APACHE). See [NOTICE](NOTICE) for attribution and trademarks.

<sub>Made by <a href="https://www.arkor.dev/">Arkor</a> and contributors</sub>
