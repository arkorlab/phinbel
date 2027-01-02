# Worker APIs and limits

[日本語](workers.ja.md) · [Installation](../README.md#try-the-source-build) · [Registry](../README.md#compatibility-registry)

Phinbel changes the Worker build. It leaves the sources and packages on disk intact. A rule targets the **installed version and selected entry**. A transitive dependency can be the only file that changes. Use `phinbel check --json` to see the reason and importer chain. A successful check only confirms that the graph builds.

## Try one operation

Install the source build and the application dependencies. For example, install `better-sqlite3@13.2.0` in a Worker project and put this in `src/worker.mjs`.

```js
import Database from 'better-sqlite3';

export default {
  fetch(request) {
    const db = new Database(':memory:');
    try {
      const input = new URL(request.url).searchParams.get('name') ?? 'Worker';
      const row = db.prepare('select upper(?) as name').get(input);
      return Response.json(row);
    } finally {
      db.close();
    }
  },
};
```

Use a fresh output directory. This `wrangler.jsonc` targets the CLI output and includes any Wasm siblings. The examples use compatibility date `2026-12-17`, where Node.js compatibility is enabled by default. Older dates may require `nodejs_compat` and support for specific built-ins. Phinbel never changes runtime flags.

```json
{
  "name": "phinbel-worker",
  "main": "compiled/worker.mjs",
  "compatibility_date": "2026-12-17",
  "no_bundle": true,
  "find_additional_modules": true,
  "rules": [{ "type": "CompiledWasm", "globs": ["**/*.wasm"], "fallthrough": false }]
}
```

```sh
pnpm exec phinbel check src/worker.mjs --strict --json
pnpm exec phinbel build src/worker.mjs -o compiled/worker.mjs --strict
pnpm exec wrangler deploy --dry-run --outdir .worker-check
pnpm exec wrangler dev --local
```

Request `/?name=cloud`. The response should be `{"name":"CLOUD"}`. The dry run checks the deployment layout without publishing. Keep only the current build's files in `compiled/`. A stale module can otherwise be uploaded too.

For [compatibility dates](https://developers.cloudflare.com/workers/configuration/compatibility-flags/) before `2026-08-04`, enable `nodejs_compat` for this example. Some Node modules require additional flags on older dates.

The linked WebP codecs work with both module registries. When `import.meta.url` is missing, the CLI uses `file:///bundle/` as the base for static Wasm and job URLs it has linked. Other uses such as `createRequire(import.meta.url)` may still require `new_module_registry` before `2026-11-17`.

### Defer initialization in a fetch-only Worker

If startup is expensive, you can load the built module on the first request. This example assumes the only handler is a default object with a `fetch` method. After building, save this file as `compiled/entry.mjs`.

```js
export default {
  async fetch(request, env, ctx) {
    const { default: handler } = await import('./worker.mjs');
    return handler.fetch(request, env, ctx);
  },
};
```

Change `main` to `compiled/entry.mjs` and add `{ "type": "ESModule", "globs": ["**/worker.mjs"], "fallthrough": false }` to `rules`. Keep the Wasm rule and both bundling settings above. Check that the dry run includes both JS files and any Wasm files. Test the first and subsequent requests.

Initialization now uses the first request's CPU budget. Modules are cached per isolate, so keep request data and I/O handles out of module scope. This wrapper does not forward named exports, classes, scheduled events or queue handlers.

## What changes at runtime

These are examples of supported operations. Check the exact release, arguments and result you need. A package can expose other functions that still require Node or a host OS.

| Area                      | Operations and boundaries                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| ------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Generated code            | Selected schema validators, serializers, parsers and templates use a JS interpreter. Keep schemas, templates, helpers and generated code trusted. No global `eval` or `Function` patch.                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| Loading and builds        | Selected loaders resolve files in the Worker filesystem. Explicit loader registrations use the current operation. esbuild, SWC, Lightning CSS, RE2, Rollup and Tree-sitter use linked engines for supported transforms. TypeScript 7 single-file calls use the bundled TypeScript 6 JS compiler. No resident compiler service.                                                                                                                                                                                                                                                                                                                              |
| SQL                       | `better-sqlite3`, `sqlite3` and local libSQL operations use SQLite in memory or temporary files. Check the available binding, callback and transaction methods. No native extensions, encrypted databases or replication. Generate Prisma clients before bundling.                                                                                                                                                                                                                                                                                                                                                                                          |
| Other databases           | PGlite uses PostgreSQL Wasm with smaller startup buffers and bundled extensions. DuckDB uses its blocking Wasm engine. The DuckDB Node adapter reads primitive Arrow columns and bound queries. Level and LMDB adapters use local stores with their own snapshots. They cannot open native database files. Polars supports eager primitive columns and aggregates.                                                                                                                                                                                                                                                                                          |
| Files                     | `/bundle` is read-only. `/tmp` belongs to a request. Watchers poll and must be closed. `fs-ext` supports advisory `flock` on stable paths opened by a module directly importing the verified add-on. Shared and exclusive locks coordinate within the operation. A synchronous conflict throws `EAGAIN`. No cross-request locking, `fcntl`, `seek` or `statVFS`.                                                                                                                                                                                                                                                                                            |
| Images and documents      | `sharp` handles PNG, JPEG, static WebP and raw pixel buffers up to 8,388,608 pixels. It supports resize, crop, quarter turns, JPEG EXIF orientation, flip, flop, alpha, grayscale and saving images under `/tmp`. Include both WebP Wasm modules in the deployment. Canvas and resvg render with CPU engines. CanvasKit starts with an 8 MiB Wasm heap that grows on demand. Dispose of surfaces when finished. PDFium handles text extraction and page rasterization. Office, Parquet, SVG, HTML and XML adapters support selected readers, writers and formatting options. Results can differ from libvips, ImageMagick, Poppler or native XML libraries. |
| Language and ML           | Japanese tokenization uses compact IPADIC. Tesseract uses linked Wasm with English data or a supplied local model. ONNX and TensorFlow.js use CPU execution. Budget memory for the specific model, activations and input. No GPU, native custom operators or external OCR service.                                                                                                                                                                                                                                                                                                                                                                          |
| Archives and media        | Supported wrappers run 7-Zip, FFmpeg and FFprobe inside the Worker. Inputs and outputs can be buffered in memory. Installer paths identify local commands for compatible wrappers. Arbitrary executable paths, shell pipelines and long-running processes are unavailable. Review the engine licenses before redistribution.                                                                                                                                                                                                                                                                                                                                |
| Services                  | Server test clients use the local Worker HTTP bridge. `@grpc/grpc-js` 1.14.7 accepts insecure loopback bindings with binary gRPC-Web transport. The original handlers, serializers and interceptors run in the Worker. A client buffers requests until half-close. No live bidirectional transport, TCP listener, TLS or HTTP/2 server.                                                                                                                                                                                                                                                                                                                     |
| Passwords and compression | Selected bcrypt and Argon2 wrappers keep their library formats and use JS implementations. Compression adapters use JS or linked Wasm. Check the real input sizes and cost parameters against the Worker budget.                                                                                                                                                                                                                                                                                                                                                                                                                                            |

### FFmpeg discovery and media processing

The Phinbel build reads version and capability information from the pinned FFmpeg and FFprobe module. Only exact discovery commands issued by `ffmpeg` and `fluent-ffmpeg` use the generated lists. Other arguments, file inspection and conversions run on fresh Wasm instances.

In the [image metadata test](../test/media.test.mjs), `ffmpeg@1.1.3` uses no instances for format or encoder discovery and one for FFprobe. Each instance starts with 32 MiB of linear memory. Allow room for the media itself and any concurrent calls.

### Testing HTTP routes

The [local request tests](../test/server-entries.test.mjs) use Fastify 5.12.10's `app.inject()` to validate path parameters and return only the fields in the response schema. With `find-my-way` 9.11.0 you can match hosts, decode paths and add routes after `compile()`. The interpreter runs the generated code, so do not expect `compile()` to make lookups faster. Use trusted route definitions and schemas.

### Tasks, commands and callbacks

- Pool and thread wrappers schedule work cooperatively in **the same isolate**. They offer neither parallel CPU execution nor a security boundary. The CLI can link a supported job specified by a static file path in the entry. It cannot discover arbitrary computed imports. Finish or close jobs before leaving the request.
- Selected spawn wrappers handle trusted synchronous Node-style scripts, `node --version`, `-e`, `-p`, `-c`, local files and stdin. `which('node')` can return `phinbel:/bin/node`, a virtual identifier for these wrappers. The interpreter has per-invocation arguments, environment and output. It cannot provide process isolation, shell expansion, asynchronous script execution or an OS PID. Direct `node:child_process` imports stay with the host.
- Git integration supports a subset of local operations through isomorphic-git. A version query reports the JS backend. No host Git installation, SSH agent, system configuration or remote helper is provided.
- `deasync` 0.1.33 accepts immediately completed error-first callbacks. In the CLI entry, the linker can suspend **an existing async function** at directly traceable, non-escaping wrapper calls and `deasync.sleep(ms)`. Other requests can run while it waits. Sync callers and mixed-use wrappers cannot wait for timers or I/O. The adapter rejects a blocking wait with `ENOTSUP`.

### Measurements that Workers cannot provide

Workers do not expose host CPU counters, physical RAM or a PID table. `pidusage` is reported as unsupported, including in strict mode. `os-utils` and `systeminformation` reject unavailable CPU or RAM probes. `node-os-utils` reports a failed monitor result. An isolate's memory limit is not a measurement of host RAM. `@sentry/profiling-node` can construct the integration with sampling off. Enabling CPU sampling throws `ENOTSUP`.

Restify 12.1.0 normally loads `pidusage` with its built-in plugins. Phinbel removes that dependency from the CPU throttle so ordinary routes work in strict mode. Calling `restify.plugins.cpuUsageThrottle()` throws `ENOTSUP`. Direct imports of `pidusage` still fail the strict check.

## Bundles and verification

The CLI emits ES modules and any required precompiled `.wasm` files. For a custom bundler, use its Workers integration for imports of `WebAssembly.Module`. Keep an explicit esbuild loader if you already have one. The CLI also recognizes selected literal package resource URLs and task files. Those entry rewrites are separate from package source rules. Support for a CLI example does not imply identical results in Next.js, a browser build or another bundler.

Use the [Cloudflare limits](https://developers.cloudflare.com/workers/platform/limits/) for the target account. At verification the size ceiling was 64 MiB **uncompressed**, the memory budget was 128 MB per isolate including JS and Wasm, and the startup limit was one second. Count all emitted modules and other assets. Keep expensive work inside the handler, bound input and output sizes, and test concurrent requests. Miniflare exercises local workerd. It cannot guarantee production startup, CPU, memory or deployment acceptance.

The [Rolldown and Vite adapters](../test/vite-utilities.test.mjs) load each Oxc engine on first use. The parser, transformer and resolver each start with 64 MiB of Wasm memory in the tested versions. Once loaded, they can stay in memory across requests. Use a single engine per Worker. Loading two leaves no room for JavaScript in the isolate.

The executable examples in [the tests](../test) check real outputs, errors and repeated requests. Run `pnpm run build` first. For focused examples see [databases](../test/analytics.test.mjs), [commands](../test/commands.test.mjs), [callbacks](../test/callbacks.test.mjs), [gRPC](../test/grpc.test.mjs), [file locks](../test/flock.test.mjs), [media](../test/media.test.mjs) and [unavailable host APIs](../test/worker-limits.test.mjs).
