import { buildToolSource, toolRules } from './build-tool-source.js';
import { commandRules, commandSource } from './command-source.js';
import { dartSass } from './dart-source.js';
import { standardFonts, svgFonts, workbook } from './document-source.js';
import { esbuildWasm } from './esbuild-source.js';
import { instrumentationRules, instrumentationSource } from './instrumentation-source.js';
import { kuromojin } from './japanese-source.js';
import { moduleRules, moduleSource } from './modules-source.js';
import { napiRules, napiSource } from './napi-source.js';
import { ocrSource } from './ocr-source.js';
import { optionalRules, optionalSource } from './optional-source.js';
import { adapterRequest, packageAssets } from './package-assets.js';
import { pdfReader, pdfWorker, pdfFiles } from './pdf-source.js';
import { swaggerPath, templates } from './swagger-source.js';
import { taskRules, taskSource } from './task-source.js';
import { declarations } from './typescript-source.js';
import { wasmRules, wasmSource } from './wasm-source.js';
import { watchRules, watchSource } from './watch-source.js';

type Row = [string, string | string[], string | string[], string, boolean?];
const files: Row[] = [
  [
    'acorn',
    '1.2.2',
    'dist/acorn.js',
    'Look up parser keywords in sets without compiling JavaScript on first import.',
  ],
  [
    '@grpc/grpc-js',
    '1.14.7',
    ['build/src/server.js', 'build/src/channel.js'],
    'Use the Worker HTTP bridge to serve binary gRPC-Web on a request-local loopback port. No TCP listener, TLS or native HTTP/2.',
    true,
  ],
  [
    'deasync',
    '0.1.33',
    'index.js',
    'Use synchronous error-first callbacks. A pending callback needs an async call site linked by the CLI. Synchronous waits throw ENOTSUP.',
  ],
  [
    'fs-ext',
    '2.1.1',
    'fs-ext.js',
    'Coordinate advisory locks on stable paths opened by the same module in this request. Synchronous conflicts throw. No OS locks, fcntl, seek or statVFS.',
    true,
  ],
  [
    'nodejs-polars',
    '0.26.2',
    'bin/native-polars.js',
    'Keep the public JS wrappers with primitive eager columns, rows and aggregates. No Rust lazy plans or native I/O.',
    true,
  ],
  [
    'node-tesseract-ocr',
    '2.2.1',
    'src/index.js',
    'Run Tesseract Wasm on local image data and return text, TSV or hOCR.',
    true,
  ],
  [
    'tesseract.js',
    '7.0.0',
    ['src/createWorker.js', 'src/worker-script/index.js'],
    'Run one in-process Wasm OCR instance per worker with English or local traineddata.',
    true,
  ],
  [
    '@duckdb/node-bindings',
    '2.0.1-r.2',
    'duckdb.js',
    'Use the linked DuckDB Wasm CPU engine for in-memory connections, queries, and read-only Arrow chunks.',
    true,
  ],
  [
    '@duckdb/node-api',
    '2.0.1-r.2',
    ['lib/DuckDBConnection.js', 'lib/DuckDBDataChunk.js'],
    'Read primitive columns from DuckDB Wasm and use its positional parameter binding.',
    true,
  ],
  [
    'onnxruntime-node',
    '1.31.1',
    'dist/index.js',
    'Use the ONNX Runtime Web CPU execution provider with a linked Wasm module and one thread. GPU providers and native custom operators are unavailable.',
  ],
  [
    'htmltidy2',
    '1.2.0',
    'htmltidy.js',
    'Repair UTF-8 HTML with parse5 and optionally format it. Only HTML output and common formatting options are supported.',
    true,
  ],
  [
    '7zip-min',
    '3.0.3',
    ['src/index.mjs', 'src/index.js'],
    'Run local pack, list and unpack operations with a private 7-Zip Wasm filesystem.',
    true,
  ],
  [
    'node-7z',
    '3.0.0',
    'src/lifecycle.js',
    'Preserve the event parser and use a linked 7-Zip Wasm module for local archive operations.',
    true,
  ],
  [
    '7zip-bin',
    ['5.1.1', '5.2.0'],
    'index.js',
    'Expose the path to the linked 7-Zip Wasm module for archive wrappers. No native executable.',
    true,
  ],
  [
    'ffmpeg',
    '1.1.3',
    ['dist/index.js', 'dist/index.cjs'],
    'Probe and convert local media using the single-thread FFmpeg and FFprobe Wasm entry points.',
    true,
  ],
  [
    'ffmpeg-stream',
    '1.0.1',
    'lib/index.js',
    'Use buffered local FFmpeg Wasm conversions. There are no background processes.',
    true,
  ],
  [
    'fluent-ffmpeg',
    '2.1.3',
    ['lib/fluent-ffmpeg.js', 'lib/processor.js', 'lib/ffprobe.js', 'lib/capabilities.js'],
    'Use the linked FFmpeg Wasm tools instead of discovering executables on PATH.',
    true,
  ],
  ['node-ffprobe', '3.0.0', 'lib/ffprobe.js', 'Probe local files with FFprobe Wasm.', true],
  ['ffprobe', '1.1.2', 'index.js', 'Probe local files with FFprobe Wasm.', true],
  [
    'get-video-dimensions',
    '1.0.0',
    'index.js',
    'Read the coded dimensions of the first video track with Mediabunny.',
    true,
  ],
  [
    '@ffmpeg-installer/ffmpeg',
    '1.1.0',
    'index.js',
    'Resolve the installed FFmpeg Wasm module path and report its version. Not a native executable.',
    true,
  ],
  [
    '@ffprobe-installer/ffprobe',
    '2.1.2',
    'index.js',
    'Resolve the installed FFprobe Wasm module path and report its version. Not a native executable.',
    true,
  ],
  [
    'simple-git',
    '4.3.0',
    ['dist/index.mjs', 'dist/index.cjs'],
    'Execute a subset of Git commands on local Worker files with isomorphic-git. Version reports that backend, not a host binary.',
    true,
  ],
  [
    '@napi-rs/simple-git',
    '1.2.0',
    'index.js',
    'Initialize and inspect local Git repositories without loading a native git2 binding.',
    true,
  ],
  [
    'git-rev-sync',
    '3.0.2',
    'index.js',
    'Read Git branches and object IDs from local HEAD and ref files without invoking a shell.',
    true,
  ],
  [
    'gitlog',
    '5.1.0',
    'dist/index.js',
    'Read local Git history through isomorphic-git with the original field and result parsers.',
    true,
  ],
  [
    'git-raw-commits',
    '5.0.1',
    'src/index.js',
    'Read commit messages and ranges with isomorphic-git and the original stream interface.',
    true,
  ],
  [
    '@napi-rs/nice',
    '1.1.1',
    'nice.js',
    'Read the virtual process priority via node:os. Host scheduling and priority changes are unavailable.',
    true,
  ],
  [
    'exifr',
    '7.1.3',
    ['dist/full.esm.mjs', 'dist/full.umd.js'],
    'Load the built-in readers for image metadata from workerd when Node.js compatibility is active.',
  ],
  [
    'exiftool-vendored',
    '39.6.0',
    'dist/ExifTool.js',
    'Read image dimensions and embedded EXIF tags from bytes without spawning ExifTool. No metadata editing.',
    true,
  ],
  [
    'webp-converter',
    '3.0.1',
    ['dist/index.js', 'dist/index.cjs'],
    'Encode static PNG/JPEG images to WebP and decode them through libwebp Wasm.',
    true,
  ],
  [
    '@jsquash/webp',
    '1.5.0',
    ['codec/enc/webp_enc.js', 'codec/dec/webp_dec.js', 'codec/enc/webp_enc_simd.js'],
    'Keep the image-data shim inside the WebP binding without writing Worker globals.',
    true,
  ],
  [
    'gm',
    '1.25.1',
    'lib/command.js',
    'Keep the GraphicsMagick builder and callbacks. Identify, resize, crop and encode PNG/JPEG, and rasterize PDFs with PDFium.',
    true,
  ],
  [
    'imagemagick',
    '0.1.3',
    'imagemagick.js',
    'Run supported identify and convert operations with local image codecs and the Worker filesystem.',
    true,
  ],
  [
    'pdf-to-text',
    '0.0.7',
    'index.js',
    'Extract plain UTF-8 text from PDF pages using PDFium without a pdftotext executable.',
    true,
  ],
  [
    'pdf-text-extract',
    '1.5.0',
    'index.js',
    'Extract plain UTF-8 text from PDF pages using PDFium without a pdftotext executable.',
    true,
  ],
  [
    'node-poppler',
    '11.0.0',
    'src/index.js',
    'Read local PDF text with PDFium. No Poppler binaries or external command support.',
    true,
  ],
  [
    'pdf-image',
    '2.0.0',
    'index.js',
    'Use PDFium to rasterize local PDF pages to PNG or JPEG without starting ImageMagick.',
    true,
  ],
  [
    'oxfmt',
    '0.85.0',
    'dist/index.js',
    'Use Prettier standalone for the shared formatting API and report unsupported options.',
  ],
  [
    'mmmagic',
    '0.5.3',
    'lib/index.js',
    'Use libmagic Wasm, its matching database, and a private filesystem for byte and file detection.',
    true,
  ],
  [
    'tree-sitter',
    '0.21.1',
    'index.js',
    'Load the Web Tree-sitter parser synchronously with linked language grammars.',
    true,
  ],
  [
    '@ast-grep/napi',
    '0.51.4',
    'index.js',
    'Load the matching ast-grep Wasm engine and its JavaScript, TypeScript, TSX, HTML and CSS grammars. ESM only.',
    true,
  ],
  [
    'tree-sitter-json',
    '0.24.8',
    'bindings/node/index.js',
    'Load the compiled grammar shipped by this release instead of a platform-specific native binary.',
    true,
  ],
  [
    'tree-sitter-javascript',
    '0.25.0',
    'bindings/node/index.js',
    'Load the compiled grammar shipped by this release instead of a platform-specific native binary.',
    true,
  ],
  [
    'tree-sitter-typescript',
    '0.23.2',
    'bindings/node/index.js',
    'Load the compiled grammar shipped by this release instead of a platform-specific native binary.',
    true,
  ],
  [
    'tree-sitter-css',
    '0.25.0',
    'bindings/node/index.js',
    'Load the compiled grammar shipped by this release instead of a platform-specific native binary.',
    true,
  ],
  [
    'tree-sitter-html',
    '0.23.2',
    'bindings/node/index.js',
    'Load the compiled grammar shipped by this release instead of a platform-specific native binary.',
    true,
  ],
  [
    'libxmljs2',
    '0.37.0',
    'index.js',
    'Parse UTF-8 XML and query the document with XPath using xmldom and xpath. No DTD or native API.',
    true,
  ],
  [
    'viz.js',
    '2.1.2',
    ['full.render.js', 'lite.render.js'],
    'Use the in-memory Graphviz runtime without mounting a native Node filesystem.',
  ],
  [
    'graphviz',
    '0.0.9',
    'lib/deps/graph.js',
    'Render DOT to SVG and other text formats with Graphviz Wasm in the request.',
    true,
  ],
  [
    'excel-export',
    ['0.3.11', '0.5.1'],
    'index.js',
    'Keep workbook state local to one execution and avoid deleting lexical bindings.',
    true,
  ],
  [
    'excel-export',
    '0.5.1',
    'sheet.js',
    'Avoid deleting a lexical binding in the worksheet writer.',
    true,
  ],
  [
    'node-zip',
    '1.1.1',
    'lib/nodezip.js',
    'Export the JSZip constructor wrapper without writing a global.',
    true,
  ],
  [
    'xlsx-style',
    '0.8.13',
    ['dist/cpexcel.js', 'ods.js', 'xlsx.js'],
    'Resolve the code page tables and sheet utilities from this installation.',
    true,
  ],
  [
    'officegen',
    '0.6.5',
    'lib/core/index.js',
    'Use the Transform and PassThrough constructors provided by the host.',
    true,
  ],
  [
    '@dsnp/parquetjs',
    '1.9.4',
    ['dist/gen-nodejs/parquet_types.js', 'dist/lib/util.js'],
    'Link the browser protocol implementation in Thrift and retain the Worker filesystem.',
    true,
  ],
  [
    'lindera',
    '7.5.0',
    'index.js',
    'Run Unicode normalization and mapping CharacterFilters with original UTF-8 byte offsets. Native analyzers are unavailable.',
    true,
  ],
  [
    'tokenizers',
    '1.0.1',
    'index.js',
    'Use the Hugging Face JS tokenizer with local tokenizer.json 1.0 models.',
    true,
  ],
  [
    '@huggingface/transformers',
    '4.4.0',
    'dist/transformers.web.js',
    'Initialize the default random stream and cache file randomness during use, inside a request.',
    true,
  ],
  [
    'kuromojin',
    '3.1.0',
    ['lib/analyzer/loader/platform.js', 'lib/kuromojin.js'],
    'Link the compact IPADIC dictionary and isolate all input text and token caches.',
    true,
  ],
  [
    'kuromoji',
    '0.1.2',
    'src/TokenizerBuilder.js',
    'Tokenize against the matching compact IPADIC dictionary through kuromojin without XMLHttpRequest.',
    true,
  ],
  [
    'kuroshiro-analyzer-kuromoji',
    '1.1.0',
    ['lib/index.js', 'src/index.js'],
    'Resolve the default dictionary from the bundled tokenizer without a runtime package lookup.',
    true,
  ],
  [
    'sass',
    '2.3.0',
    'sass.dart.js',
    'Compile the Dart SDK’s constant functions and use the Worker URL module.',
    true,
  ],
  [
    'sass-embedded',
    '2.3.0',
    'dist/lib/index.js',
    'Use the same release of Dart Sass for JS instead of starting an external Dart process.',
    true,
  ],
  [
    'serialize-javascript',
    '6.0.2',
    'index.js',
    'Generate a fresh serialization marker inside each invocation, never during module import.',
    true,
  ],
  [
    'happy-dom',
    '21.0.4',
    'lib/window/VMGlobalPropertyScript.js',
    'Provide the static Window intrinsics for DOM operations. Script execution and VM isolation are unavailable.',
    true,
  ],
  [
    'docx-templates',
    '4.15.1',
    'lib/jsSandbox.js',
    'Use scoped template expressions with explicit helpers for trusted Word documents.',
    true,
  ],
  [
    'posthtml-expressions',
    '2.0.0',
    ['lib/index.js', 'lib/locals.js', 'lib/placeholders.js'],
    'Evaluate trusted HTML template expressions without a Node VM.',
    true,
  ],
  [
    '@vanilla-extract/integration',
    '8.0.11',
    ['dist/vanilla-extract-integration.cjs.dev.js', 'dist/vanilla-extract-integration.cjs.prod.js'],
    'Run trusted stylesheet modules with the same bundled CSS adapter.',
    true,
  ],
  [
    'jison',
    '0.4.18',
    'lib/util/set.js',
    'Define mixin function names with configurable property descriptors.',
  ],
  [
    'liquid-node',
    '3.0.1',
    'lib/liquid/template.js',
    'Preserve the template receiver in Promise continuations under strict mode.',
    true,
  ],
  [
    'html-docx-js',
    '0.3.1',
    [
      'build/internal.js',
      'build/templates/document.js',
      'build/templates/mht_document.js',
      'build/templates/mht_part.js',
    ],
    'Make the published Word templates valid ES modules without dynamic scopes.',
    true,
  ],
  [
    'haml',
    '0.4.3',
    'lib/haml.js',
    'Interpret generated JavaScript for trusted Haml templates without V8 eval.',
    true,
  ],
  [
    'haml-coffee',
    '1.14.1',
    'index.js',
    'Use the shipped JavaScript Haml compiler and interpret trusted CoffeeScript templates.',
    true,
  ],
  [
    'sqlite3',
    '5.1.7',
    'lib/sqlite3.js',
    'Run the sqlite3 callback API on request-local SQLite databases. Connections cannot be cached across requests.',
    true,
  ],
  [
    '@mapbox/mbtiles',
    '0.12.1',
    'lib/mbtiles.js',
    'Bundle the tile schema from the matched MBTiles installation.',
    true,
  ],
  [
    'iconv-lite',
    '0.4.25',
    'lib/index.js',
    'Use the installed stream codecs even when their browser mapping is disabled.',
    true,
  ],
  [
    'dtrace-provider',
    '0.8.8',
    'dtrace-provider.js',
    'Use the built-in optional DTrace fallback without probing native addons.',
    true,
  ],
  [
    'later',
    '1.2.0',
    'index.js',
    'Load the published scheduler without instrumented test files or global assignments.',
  ],
  [
    'swagger-ui-dist',
    '5.36.0',
    'absolute-path.js',
    'Materialize the shipped Swagger UI static assets on the request filesystem.',
    true,
  ],
  [
    'swagger-ui-express',
    '5.0.1',
    'index.js',
    'Defer static assets until Express serves a request.',
    true,
  ],
  [
    'typeorm',
    '1.1.4',
    'browser/index.js',
    'Use the installed server-side TypeORM implementations for Node database drivers.',
    true,
  ],
  [
    'app-root-path',
    '3.1.0',
    'browser-shim.js',
    'Derive the application root from the Workers bundle when require.main is missing.',
    true,
  ],
  [
    'swagger-typescript-api',
    '13.15.0',
    ['dist/src-Cs9OY0NY.cjs', 'dist/src-YyqMa2Ky.mjs'],
    'Include the installed API templates so trusted OpenAPI documents can be converted without a host filesystem.',
    true,
  ],
  [
    'ts-json-schema-generator',
    '3.0.0',
    'dist/factory/generator.js',
    'Generate schemas with the JS TypeScript compiler and the 2.10 generator without spawning a compiler process.',
    true,
  ],
  [
    '@typescript/twoslash',
    '3.1.0',
    ['dist/twoslash.esm.js', 'dist/twoslash.cjs.development.js'],
    'Use Worker paths, TypeScript and LZ-String without browser stubs.',
    true,
  ],
  [
    '@typescript/vfs',
    '1.3.5',
    ['dist/vfs.esm.js', 'dist/vfs.cjs.development.js'],
    'Find declaration libraries via the active compiler’s system and resolve Node built-ins statically.',
    true,
  ],
  [
    'typescript',
    '7.1.2',
    ['dist/api/sync/api.js', 'dist/api/async/api.js'],
    'Run single-file TypeScript 7 API requests with the TypeScript 6 JavaScript compiler. Server features require an explicit transport.',
    true,
  ],
  [
    'rollup-plugin-dts',
    '6.5.1',
    ['dist/rollup-plugin-dts.mjs', 'dist/rollup-plugin-dts.cjs'],
    'Statically link the project’s compiler or the TypeScript 6 JavaScript fallback.',
    true,
  ],
  [
    'esbuild-runner',
    '2.2.2',
    'lib/cache.js',
    'Avoid reusing cached output between requests with identical filenames and timestamps.',
    true,
  ],
  [
    '@esbuild-kit/core-utils',
    '3.3.2',
    'dist/index.js',
    'Transform source without a background disk cache or startup timer.',
    true,
  ],
  [
    'esbuild-wasm',
    '0.28.2',
    ['lib/browser.js', 'lib/main.js', 'esm/browser.js'],
    'Execute esbuild using its linked Go Wasm and the request filesystem, without a background Worker.',
    true,
  ],
  [
    'esbuild',
    ['0.18.20', '0.25.12', '0.28.2'],
    'lib/main.js',
    'Run synchronous and asynchronous builds and transforms with esbuild-wasm 0.28.2 instead of an external process.',
    true,
  ],
  [
    'lmdb',
    '3.5.12',
    ['index.js', 'node-index.js', 'dist/index.cjs'],
    'Use transactions over a request-local byte store. No memory mapping, encryption, duplicate keys or native LMDB files.',
    true,
  ],
  [
    'ordered-binary',
    '1.6.3',
    ['index.js', 'dist/index.cjs'],
    'Decode ordered string keys without generating a reader at runtime.',
  ],
  [
    'node-lmdb',
    '0.10.1',
    'index.js',
    'Use typed reads and writes with explicit request-local transactions, without a native LMDB environment.',
    true,
  ],
  [
    'classic-level',
    '3.0.0',
    'index.js',
    'Keep Level data in a sorted memory store with a request-local snapshot in /tmp. Native databases cannot be opened.',
    true,
  ],
  [
    'leveldown',
    '6.1.1',
    'leveldown.js',
    'Keep Level data in a sorted memory store with a request-local snapshot in /tmp. Native databases cannot be opened.',
    true,
  ],
  [
    'pouchdb',
    '9.0.0',
    ['lib/index.js', 'lib/index.es.js'],
    'Isolate local database caches and change events between Worker requests. Close a database before reopening its path.',
    true,
  ],
  [
    'pouchdb-node',
    '9.0.0',
    ['lib/index.js', 'lib/index.es.js'],
    'Isolate local database caches and change events between Worker requests. Close a database before reopening its path.',
    true,
  ],
  [
    'proper-lockfile',
    '4.1.2',
    ['lib/adapter.js', 'lib/lockfile.js'],
    'Keep exclusive lock directories and record timestamps on files in the request-local filesystem.',
    true,
  ],
  [
    '@node-rs/jieba',
    '2.0.4',
    ['browser.js', 'index.js', 'dict.js'],
    'Use a compact index of the installed Jieba dictionaries for tokenization and keyword extraction.',
    true,
  ],
  [
    'nodejieba',
    '3.5.8',
    'index.js',
    'Use CppJieba dictionary data with the in-process word segmenter.',
    true,
  ],
  [
    'vite',
    '8.4.6',
    'dist/node/chunks/node.js',
    'Use the Worker’s case-sensitive filesystem without probing the development client on disk.',
    true,
  ],
  [
    'vite-node',
    '6.0.0',
    'dist/client.mjs',
    'Run trusted Vite SSR modules without node:vm. Only use trusted source.',
    true,
  ],
  [
    'rolldown',
    '1.6.0',
    ['dist/shared/binding-C8KwUxBc.mjs', 'dist/shared/parse-KlP_IyXh.mjs'],
    'Run parsing and transformation utilities on the single-threaded Oxc bindings. Native builds and watchers remain unavailable.',
    true,
  ],
  [
    '@tailwindcss/oxide',
    '4.3.5',
    'index.js',
    'Extract candidates with single-threaded Oxide and scan the Worker filesystem.',
    true,
  ],
  [
    '@tailwindcss/node',
    '4.3.5',
    ['dist/index.mjs', 'dist/index.js'],
    'Compile Tailwind utilities without registering a Node.js module cache hook.',
    true,
  ],
  [
    'lightningcss',
    ['1.31.1', '1.33.0'],
    'node/index.js',
    'Use the Lightning CSS 1.33.0 parser and optimizer compiled to WebAssembly.',
    true,
  ],
  [
    'rollup',
    ['4.71.1', '5.2.1'],
    'dist/native.js',
    'Use Rollup’s matching WebAssembly parser with its published AST decoder.',
    true,
  ],
  [
    '@swc/core',
    '1.16.32',
    'index.js',
    'Use the compiler’s official WebAssembly fallback without probing platform binaries.',
    true,
  ],
  [
    're2',
    '1.28.0',
    're2.js',
    'Run Unicode string matches with the WebAssembly build of the RE2 engine.',
    true,
  ],
  [
    'tiktoken-node',
    '0.0.7',
    ['index.mjs', 'index.cjs'],
    'Use the WebAssembly BPE tokenizer with the Node string and number-array interfaces.',
    true,
  ],
  [
    '@css-inline/css-inline',
    '1.0.3',
    'index.js',
    'Use the matched WebAssembly inliner for embedded CSS. External stylesheets need separate loading.',
  ],
  [
    'pdfjs-dist',
    ['6.4.299', '6.5.438'],
    'legacy/build/pdf.mjs',
    'Load the matching PDF.js handler, font data and CMaps in the Worker.',
    true,
  ],
  [
    'pdfjs-dist',
    ['5.4.296', '6.4.299', '6.5.438'],
    'legacy/build/pdf.worker.mjs',
    'Use the precompiled image and color decoders with the PDF.js handler.',
    true,
  ],
  [
    'pdf-parse',
    '2.4.5',
    'dist/pdf-parse/web/pdf-parse.es.js',
    'Resolve the installed PDF.js handler and raster canvas without browser globals.',
    true,
  ],
  [
    'pdf-to-img',
    '7.0.2',
    'dist/index.js',
    'Use the bundled PDF.js asset location in the Worker filesystem.',
    true,
  ],
  [
    'pdf-to-png-converter',
    '4.3.0',
    'out/pdfjsLoader.js',
    'Use the bundled PDF.js asset location and its compiled decoders.',
    true,
  ],
  [
    'pdf-parse-new',
    '2.1.0',
    'index.js',
    'Defer filesystem lookup of the optional Markdown renderer until it is requested.',
    true,
  ],
  [
    '@jimp/plugin-print',
    '0.16.13',
    'dist/index.js',
    'Resolve optional bitmap font files from DIRNAME or the Worker filesystem.',
    true,
  ],
  [
    '@resvg/resvg-js',
    '2.6.2',
    'index.js',
    'Render SVGs with the corresponding resvg WebAssembly implementation.',
    true,
  ],
  [
    '@napi-rs/canvas',
    ['0.1.80', '1.0.13', '1.2.1'],
    'index.js',
    'Use the Skia CPU surface for 2D drawing and raster export.',
    true,
  ],
  [
    'canvas',
    '3.2.5',
    ['index.js', 'browser.js'],
    'Use Skia for Worker Canvas 2D rendering and PNG/JPEG export.',
    true,
  ],
  [
    'skia-canvas',
    '4.0.2',
    ['lib/index.js', 'lib/browser.js'],
    'Use Skia compiled for WebAssembly for raster canvases.',
    true,
  ],
  [
    '@canvas/image',
    '2.0.0',
    'browser.js',
    'Decode and read pixels with the Skia image codec without DOM globals.',
    true,
  ],
  [
    'speedometer',
    '0.1.4',
    'index.js',
    'Measure elapsed time without starting a timer during Worker initialization.',
  ],
  [
    'prismjs',
    '1.30.0',
    'components/index.js',
    'Statically bundle the published language modules with the Prism loader.',
    true,
  ],
  [
    'stylelint-config-standard',
    '41.1.0',
    'index.js',
    'Use the published recommended rules without a runtime config path.',
  ],
  [
    'postcss-url',
    '10.1.4',
    'src/lib/decl-processor.js',
    'Make the four published URL processors available as static dependencies.',
    true,
  ],
  [
    'pdfkit',
    '0.18.0',
    'js/pdfkit.js',
    'Bundle the published standard font metrics and ICC profile.',
    true,
  ],
  [
    'pdfkit',
    '0.21.0',
    'js/pdfkit.browser.mjs',
    'Register the standard PDF fonts with the browser PDF writer.',
  ],
  [
    'pdfmake',
    '0.3.16',
    'build/pdfmake.js',
    'Register the standard fonts from the installed PDFKit dependency.',
  ],
  [
    'js-md5',
    '0.8.3',
    'src/md5.js',
    'Use explicit Node.js built-ins to avoid empty browser shims.',
    true,
  ],
  [
    'svgdom',
    '0.1.33',
    ['src/utils/textUtils.js', 'src/config.js'],
    'Open fonts from the Worker filesystem or from the packaged Open Sans data.',
    true,
  ],
  [
    '@graphql-tools/load-files',
    '8.0.11',
    'esm/matchFiles.js',
    'Resolve absolute Worker file globs against their filesystem root.',
    true,
  ],
  [
    'fs-extra',
    '11.4.1',
    'lib/remove/index.js',
    'Respect force semantics on missing Worker files.',
    true,
  ],
  [
    'compressing',
    '2.1.6',
    'lib/utils.js',
    'Open extraction files with the original numeric flags before creating a write stream.',
    true,
  ],
  [
    'queue-async',
    '1.0.7',
    'queue.js',
    'Rename the local callback that conflicts with the await keyword.',
  ],
  [
    '@eslint/eslintrc',
    '3.3.7',
    'dist/eslintrc.cjs',
    'Resolve the configuration loader from its bundled file location.',
    true,
  ],
  [
    'webpack',
    '5.114.5',
    [
      'lib/errors/ErrorHelpers.js',
      'lib/config/defaults.js',
      'lib/devtool/SourceMapDevToolPlugin.js',
      'lib/html/HtmlModulesPlugin.js',
    ],
    'Locate the webpack stack frame filter in the Worker bundle.',
    true,
  ],
  [
    '@mapbox/node-pre-gyp',
    '2.0.3',
    'lib/node-pre-gyp.js',
    'Keep CLI module lookup scoped to the published JavaScript commands.',
    true,
  ],
  [
    '@babel/eslint-parser',
    '8.1.8',
    'lib/index.js',
    'Import the bundled Babel parser without runtime require.resolve.',
    true,
  ],
  [
    'bookshelf',
    '1.2.0',
    'lib/bookshelf.js',
    'Recognize a bundled Knex instance by its callable query builder and client.',
    true,
  ],
  [
    '@hono/node-server',
    '2.2.0',
    ['dist/index.mjs', 'dist/index.cjs'],
    'Use native Worker Request and Response globals unless replacement is explicitly enabled.',
    true,
  ],
  [
    '@opentelemetry/context-async-hooks',
    '3.2.0',
    ['dist/AsyncLocalStorageContextManager.mjs', 'dist/AsyncLocalStorageContextManager.cjs'],
    'Detach old async contexts by replacing the manager’s storage on disable.',
    true,
  ],
  [
    'light-my-request',
    ['6.8.4', '7.0.3'],
    'lib/response.js',
    'Subclass the Worker HTTP ServerResponse using a class constructor.',
    true,
  ],
  [
    'superagent',
    '10.4.2',
    'lib/node/index.js',
    'Dispatch SuperTest requests to the local workerd HTTP server without loopback TCP.',
    true,
  ],
  [
    'eslint-module-utils',
    '2.14.0',
    'resolve.js',
    'Use the Worker filesystem’s case-sensitive path semantics.',
    true,
  ],
  [
    'sequelize',
    '6.37.8',
    'lib/dialects/postgres/hstore.js',
    'Load the PostgreSQL HSTORE peer only when serializing or parsing HSTORE.',
    true,
  ],
  [
    'mammoth',
    '1.13.1',
    'browser/unzip.js',
    'Accept Buffer and ArrayBuffer data in the published document reader.',
  ],
  [
    'wavefile',
    '11.0.0',
    'index.js',
    'Provide the default WaveFile namespace also available from the CommonJS entry.',
  ],
  [
    'dustjs-linkedin',
    ['2.7.5', '3.0.1'],
    'lib/dust.js',
    'Load the published parser and interpret compiled Dust templates. Use trusted input only.',
  ],
  [
    'unicorn-magic',
    '0.3.0',
    'default.js',
    'Expose the published path utilities on Workers with Node.js compatibility.',
    true,
  ],
  [
    'libheif-js',
    '1.23.7',
    'libheif/libheif.js',
    'Use the bundled JavaScript decoder without a Node.js installation path.',
    true,
  ],
  [
    '@keyv/sqlite',
    '6.2.0',
    ['dist/index.mjs', 'dist/index.cjs'],
    'Select the installed better-sqlite3 driver in Workers.',
    true,
  ],
  [
    '@libsql/client',
    ['0.8.1', '0.17.4', '0.18.0'],
    ['lib-esm/web.js', 'lib-cjs/web.js'],
    'Delegate local file URLs to the installed SQLite transport and retain the web client for remote URLs.',
    true,
  ],
  [
    'lz4',
    '0.6.5',
    ['build/lz4.js', 'lib/static.js'],
    'Select the installed JavaScript LZ4 block implementation and checksum helpers.',
    true,
  ],
  [
    'swig-templates',
    '2.0.3',
    'lib/utils.js',
    'Preserve read-only properties when extending compiled functions in strict modules.',
  ],
  [
    '@redocly/openapi-core',
    '1.34.25',
    'lib/config/config-resolvers.js',
    'Check the Worker filesystem for local plugins.',
    true,
  ],
  [
    'ts-jest',
    '29.4.16',
    ['dist/legacy/config/config-set.js', 'dist/utils/importer.js'],
    'Bundle the transformer cache digest and TypeScript compiler at build time.',
    true,
  ],
  [
    'prettier',
    '3.10.3',
    ['standalone.mjs', 'standalone.js'],
    'Supply the bundled parsers to the standalone formatter without dynamic plugin discovery.',
  ],
  ['gif-encoder-2', '1.0.5', 'src/LZWEncoder.js', 'Keep LZW scan positions local to each encoder.'],
  ['gifencoder', '2.0.1', 'lib/LZWEncoder.js', 'Keep LZW scan positions local to each encoder.'],
  ['dbf', '0.1.4', 'src/structure.js', 'Keep the DBF write offset local to each conversion.'],
  ['hamlet', '0.3.3', 'hamlet.js', 'Use the template function’s own name in strict modules.'],
  [
    'parquetjs-lite',
    '0.8.7',
    'gen-nodejs/parquet_types.js',
    'Declare the local generated Thrift constructors in strict modules.',
  ],
  ['tail-stream', '0.3.4', 'index.js', 'Export the stream API without an implicit global.', true],
  [
    'jison',
    '0.4.18',
    'lib/util/set.js',
    'Retain the mixin function names using configurable descriptors.',
  ],
  [
    'art-template',
    '4.13.4',
    'index.js',
    'Keep the template API without registering Node.js extension hooks.',
  ],
  [
    'enhanced-resolve',
    '5.27.3',
    'lib/util/graceful-fs-browser.js',
    'Make the default resolver use the Worker filesystem.',
    true,
  ],
  [
    'gpt-3-encoder',
    '1.1.4',
    'Encoder.js',
    'Bundle the package’s vocabulary and encoder table at build time.',
  ],
  ['i18n', '0.15.4', 'i18n.js', 'Allow static catalogs without a Node.js module directory.', true],
  [
    'jimp-compact',
    '0.16.1-2',
    'dist/jimp.cjs',
    'Resolve optional resources relative to the Worker bundle.',
    true,
  ],
  [
    'jsdom',
    '31.3.0',
    'lib/jsdom/living/xhr/XMLHttpRequest-impl.js',
    'Defer the unsupported synchronous XHR worker until requested.',
    true,
  ],
  [
    'jsonc-parser',
    ['2.2.1', '3.3.1'],
    'lib/umd/main.js',
    'Load the bundled ES module instead of invoking the UMD dynamic require.',
  ],
  ['pg-format', '1.0.4', 'lib/index.js', 'Bundle the SQL reserved words with the formatter.'],
  [
    'protobufjs',
    ['7.6.6', '8.8.1'],
    'src/util/fs.js',
    'Load local protocol definitions from the Worker filesystem.',
    true,
  ],
  [
    'sequelize',
    '6.37.8',
    'lib/dialects/abstract/connection-manager.js',
    'Statically resolve the installed PostgreSQL driver.',
    true,
  ],
  [
    'stylus',
    '0.64.0',
    ['lib/renderer.js', 'lib/visitor/evaluator.js'],
    'Bundle the built-in Stylus functions with the evaluator.',
    true,
  ],
  [
    'svg-captcha',
    '1.4.0',
    'lib/option-manager.js',
    'Read the included OpenType font from the bundle.',
    true,
  ],
  [
    'text-to-svg',
    '3.1.5',
    'build/src/index.js',
    'Read the default OpenType font from the bundle.',
    true,
  ],
  [
    'ts-node',
    '10.9.2',
    ['dist/configuration.js', 'dist/index.js'],
    'Resolve the TypeScript compiler without a runtime module lookup.',
    true,
  ],
  [
    'write-file-atomic',
    ['5.0.1', '6.0.0', '8.0.0'],
    'lib/index.js',
    'Use a stable module identifier for temporary file names in the Worker filesystem.',
    true,
  ],
  [
    'typescript',
    ['5.9.3', '6.0.2', '6.0.3'],
    'lib/typescript.js',
    'Use the Worker’s Node system modules for TypeScript instead of empty browser shims.',
    true,
  ],
  [
    '@ts-morph/common',
    ['0.29.1', '0.30.0'],
    'dist/typescript.js',
    'Use the Worker’s Node system modules for TypeScript instead of empty browser shims.',
    true,
  ],
];
export const packageRules = [
  ...toolRules,
  ...instrumentationRules,
  ...taskRules,
  ...watchRules,
  ...commandRules,
  ...napiRules,
  ...moduleRules,
  ...wasmRules,
  ...optionalRules,
  ...files.map(([name, versions, entries, reason, needsNode = false]) => ({
    name,
    versions: typeof versions === 'string' ? [versions] : versions,
    entries: typeof entries === 'string' ? [entries] : entries,
    reason,
    needsNode,
  })),
];

export function packageSource(
  name: string,
  version: string,
  entry: string,
  file: string,
  code: string,
  track?: (file: string) => void,
) {
  if (
    instrumentationRules.some(
      (r) => r.name === name && r.versions.includes(version) && r.entries.includes(entry),
    )
  )
    return instrumentationSource(name, code);
  if (
    toolRules.some(
      (r) => r.name === name && r.versions.includes(version) && r.entries.includes(entry),
    )
  )
    return buildToolSource(name, entry, file, code, track);
  const task = taskRules.find(
    (r) => r.name === name && r.versions.includes(version) && r.entries.includes(entry),
  );
  if (task) return taskSource(task, file, code);
  if (
    watchRules.some(
      (r) => r.name === name && r.versions.includes(version) && r.entries.includes(entry),
    )
  )
    return watchSource(name, file, code);
  if (
    commandRules.some(
      (r) => r.name === name && r.versions.includes(version) && r.entries.includes(entry),
    )
  )
    return commandSource(name, entry, file, code);
  const napi = napiRules.find(
    (r) => r.name === name && r.versions.includes(version) && r.entries.includes(entry),
  );
  if (napi) return napiSource(napi.binary, entry, file, code);
  if (
    moduleRules.some(
      (r) => r.name === name && r.versions.includes(version) && r.entries.includes(entry),
    )
  )
    return moduleSource(name, entry, file, code);
  const optional = optionalRules.find(
    (r) => r.name === name && r.versions.includes(version) && r.entries.includes(entry),
  );
  if (optional) code = optionalSource(code, optional.peers);
  if (wasmRules.some((row) => row.name === name && row.entries.includes(entry)))
    return wasmSource(name, entry, file, code, track);
  const assets = packageAssets(file, entry, track);
  const bundled = '/bundle/node_modules/' + name + '/' + entry;
  switch (name) {
    case 'acorn':
      // Jade's "with" dependency loads this parser on demand. Its generated
      // switch statements only test membership in the published word lists.
      return code.replace(
        /function makePredicate\(words\) \{\n  words = words\.split\(" "\);[\s\S]*?\n  return new Function\("str", f\);\n\}/,
        'function makePredicate(words) { const set = new Set(words.split(" ")); return word => set.has(word); }',
      );
    case '@grpc/grpc-js': {
      if (entry === 'build/src/channel.js') {
        const original =
          'this.internalChannel = new internal_channel_1.InternalChannel(target, credentials, options);';
        return code.replace(
          original,
          'this.internalChannel=require(' +
            adapterRequest(file, 'grpc/channel.js') +
            ').connect(target,credentials,options,require("./metadata").Metadata,require("./stream-decoder").StreamDecoder) ?? new internal_channel_1.InternalChannel(target,credentials,options);',
        );
      }
      const transport = 'require(' + adapterRequest(file, 'grpc/server.js') + ')';
      const start = code.indexOf('createHttp2Server(credentials) {');
      const end = code.indexOf('bindOneAddress(address, boundPortObject) {', start);
      if (start < 0 || end < 0 || !code.includes('http2.createServer(this.commonServerOptions)'))
        return code;
      return (
        code.slice(0, start) +
        'createHttp2Server(credentials) {return ' +
        transport +
        '.listen(this,credentials);}\n' +
        code.slice(end)
      ).replace(
        'const addressList = await this.resolvePort(port);',
        'const addressList=' + transport + '.address(port.path);',
      );
    }
    case 'deasync': {
      const native = code.indexOf("var fs = require('fs'),");
      const start = code.indexOf('function deasync(fn) {', native);
      const end = code.indexOf('module.exports.sleep =', start);
      if (native < 0 || start < 0 || end < 0 || !code.includes("require('bindings')('deasync')"))
        return code;
      // A wait for a queued callback would stall the Worker indefinitely.
      return (
        code.slice(0, native) +
        code.slice(start, end) +
        'function unavailable(){throw Object.assign(new Error("Workers cannot synchronously wait for an asynchronous callback"),{code:"ENOTSUP"});}\n' +
        'module.exports.sleep=module.exports.runLoopOnce=unavailable;\n' +
        'module.exports.loopWhile=function(pred){if(pred())unavailable();};\n'
      );
    }
    case 'fs-ext':
      return code.replace(
        "require('./build/Release/fs_ext.node')",
        'require(' + adapterRequest(file, 'node/locks.js') + ')',
      );
    case 'nodejs-polars':
      return code.includes('module.exports = nativeBinding;')
        ? 'module.exports = require(' + adapterRequest(file, 'polars.cjs') + ');'
        : code;
    case 'node-tesseract-ocr':
      return code.includes('require("child_process").exec')
        ? 'module.exports=require(' + adapterRequest(file, 'ml/tesseract.js') + ');'
        : code;
    case 'tesseract.js':
      return ocrSource(entry, file, code, track);
    case '@duckdb/node-bindings': {
      if (!code.includes('const getNativeNodeBinding =')) return code;
      // Use this binding release's public enum values. The library version
      // identifies the installed Wasm engine, verified against getVersion().
      const definitions = assets.read('duckdb.d.ts').toString('utf8');
      const enums: Record<string, Record<string, number | string>> = {};
      for (const [, name, body] of definitions.matchAll(/export enum (\w+) \{([^}]+)\}/g)) {
        const values: Record<string, number | string> = {};
        for (const [, key, value] of body.matchAll(/^\s*(\w+) = (\d+),/gm)) {
          values[key] = Number(value);
          values[value] = key;
        }
        enums[name] = values;
      }
      return (
        'module.exports=require(' +
        adapterRequest(file, 'duckdb.js') +
        ').bindings(' +
        JSON.stringify(enums) +
        ',require(' +
        adapterRequest(file, 'portable/duckdb-version.cjs') +
        '));'
      );
    }
    case '@duckdb/node-api':
      if (entry === 'lib/DuckDBConnection.js') {
        const original = 'async run(sql, values, types) {';
        return code.includes('phinbelQuery')
          ? code
          : code.replace(
              original,
              original +
                'if(values && node_bindings_1.default.phinbelQuery)return new DuckDBMaterializedResult_1.DuckDBMaterializedResult(await node_bindings_1.default.phinbelQuery(this.connection,sql,values,types));',
            );
      }
      return code.replace(
        'const vector = (0, vectorRegistry_1.createDuckDBVector)(node_bindings_1.default.data_chunk_get_vector(this.chunk, columnIndex), this.rowCount);',
        'const data=node_bindings_1.default.data_chunk_get_vector(this.chunk,columnIndex);' +
          'const vector=data.getItem?Object.assign(data,{type:require("./DuckDBLogicalType").DuckDBLogicalType.create(data.logical).asType()}):(0,vectorRegistry_1.createDuckDBVector)(data,this.rowCount);',
      );
    case 'onnxruntime-node':
      return code.includes('require("./backend")')
        ? 'module.exports=require(' + adapterRequest(file, 'ml/onnx.js') + ');'
        : code;
    case 'htmltidy2':
      return code
        .replace(
          "require('child_process')",
          'require(' + adapterRequest(file, 'commands/tidy.js') + ')',
        )
        .replace('var tidyExec = bin ? bin : chooseExec()', "var tidyExec = bin || 'tidy';")
        .replace(
          /if \(this\._worker\)\s+return;\s+this\._worker\.kill\(\);/,
          'if (!this._worker) return; this._worker.stdin.end();this._worker.kill();',
        )
        .replace('if (mergedOpts.showWarnings)', 'if (code && errors)')
        .replace(
          "this._worker.stdout.on('close', function () {",
          "this._worker.stdout.on('end', function () {",
        );
    case '7zip-bin':
      return code.includes('exports.path7za = getPath()')
        ? 'const {binary}=require(' +
            adapterRequest(file, 'commands/seven.js') +
            ');Object.defineProperty(exports,"path7za",{enumerable:true,get:binary});'
        : code;
    case '7zip-min':
    case 'node-7z':
      if (entry === 'src/index.mjs')
        return code.replace(
          /import \{ createRequire \} from 'module';\nconst require = createRequire\(import.meta.url\);\nconst cjs = require\('\.\/index.js'\);/,
          "import cjs from './index.js';",
        );
      return code.replace(
        "require('child_process')",
        'require(' + adapterRequest(file, 'commands/seven.js') + ')',
      );
    case '@ffmpeg-installer/ffmpeg':
    case '@ffprobe-installer/ffprobe':
      return code.includes('Could not find ff') && code.includes('verifyFile')
        ? 'module.exports=require(' +
            adapterRequest(file, 'commands/ffmpeg-installer.js') +
            ').installer("' +
            name.split('/')[1] +
            '");'
        : code;
    case 'get-video-dimensions':
      return code.includes("require('mz/child_process').execFile")
        ? 'module.exports=require(' +
            adapterRequest(file, 'commands/dimensions.js') +
            ').dimensions;'
        : code;
    case 'ffmpeg':
    case 'ffmpeg-stream':
    case 'node-ffprobe':
    case 'ffprobe':
    case 'fluent-ffmpeg': {
      if (name === 'fluent-ffmpeg') {
        if (entry === 'lib/fluent-ffmpeg.js')
          return code.replace(
            "path.join(__dirname, 'presets')",
            "'/bundle/node_modules/fluent-ffmpeg/lib/presets'",
          );
        if (entry === 'lib/capabilities.js')
          return code.replace(
            /proto\._get(Ffmpeg|Ffprobe)Path = function\(callback\) \{\n[\s\S]*?\n  \};/g,
            (body, tool: string) => {
              if (!body.includes('async.waterfall(')) return body;
              const key = tool.toLowerCase();
              return (
                'proto._get' +
                tool +
                'Path = function(callback) {callback(null,cache.' +
                key +
                'Path || "' +
                key +
                '");};'
              );
            },
          );
      }
      if (name === 'node-ffprobe') {
        // Its sloppy-mode implicit assignment would throw in a Worker
        // module, leaving the promise unsettled on both success and failure.
        code = code
          .replace("proc.on('exit', code => { exitCode = code })", '')
          .replace(
            "proc.on('close', () => resolve(JSON.parse(probeData.join(''))))",
            "proc.on('close', code => { if(code)return reject(new Error(errData.join('')||'FFprobe failed'));try{resolve(JSON.parse(probeData.join('')))}catch(e){reject(e)} })",
          );
      }
      if (name === 'ffmpeg')
        code = code.replace(
          'if (fallback !== "ffprobe") return fallback;',
          'if (fallback !== "ffprobe" || ffmpegPath.endsWith(".wasm")) return fallback;',
        );
      const id = adapterRequest(
        file,
        name === 'ffmpeg' || name === 'fluent-ffmpeg'
          ? 'commands/ffmpeg-lists.js'
          : 'commands/ffmpeg.js',
      );
      return code
        .replace(/from "(?:node:)?child_process"/g, 'from ' + id)
        .replace(/require\(["'](?:node:)?child_process["']\)/g, 'require(' + id + ')');
    }
    case 'simple-git':
      return code
        .replace(/from "node:child_process"/, 'from ' + adapterRequest(file, 'git/command.js'))
        .replace(
          'require("node:child_process")',
          'require(' + adapterRequest(file, 'git/command.js') + ')',
        );
    case '@napi-rs/simple-git':
      return code.includes('module.exports.Repository = nativeBinding.Repository')
        ? 'module.exports=require(' + adapterRequest(file, 'git/repository.js') + ');'
        : code;
    case 'git-rev-sync': {
      const start = code.indexOf('function _command(cmd, args) {');
      const end = code.indexOf('function _getGitDirectory(start) {');
      if (start < 0 || end <= start || !code.includes("require('shelljs')")) return code;
      return (
        code
          .slice(0, start)
          .replace("var childProcess = require('child_process');", '')
          .replace("require('graceful-fs')", "require('node:fs')")
          .replace("var shell = require('shelljs');", '')
          .replace("var HAS_NATIVE_EXECSYNC = childProcess.hasOwnProperty('spawnSync');", '') +
        'function _command(){throw new Error("This operation requires the Git executable");}\n' +
        code.slice(end).replace('start = module.parent.filename;', 'start = process.cwd();')
      );
    }
    case 'gitlog':
      return code
        .replace(
          'import { execFile, } from "node:child_process";',
          'import {execFilePromise} from ' + adapterRequest(file, 'git/log.js') + ';',
        )
        .replace('var execFilePromise = promisify(execFile);', '');
    case 'git-raw-commits':
      return code.replace(
        "import { GitClient } from '@conventional-changelog/git-client'",
        'import { GitClient } from ' + adapterRequest(file, 'git/log.js'),
      );
    case '@napi-rs/nice': {
      const start = code.indexOf('let nice\n');
      const end = code.indexOf('module.exports.WindowsThreadPriority =');
      return start < 0 || end <= start
        ? code
        : code.slice(0, start) +
            'const os=require("node:os");\n' +
            'exports.getCurrentProcessPriority=()=>os.getPriority();\n' +
            'exports.nice=(delta)=>{if(delta===0)return os.getPriority();throw new Error("Workers cannot change the host process priority")};\n' +
            code.slice(end);
    }
    case 'exifr':
      // Only the package's internal Node branch calls this loader, with
      // literal fs/zlib names (and http/https if fetch is unavailable).
      return code.replace(
        'return"function"==typeof require?Promise.resolve(t(require(e))):import(/* webpackIgnore: true */ e).then(t)',
        'return Promise.resolve(t(globalThis.process.getBuiltinModule("node:"+e)))',
      );
    case 'exiftool-vendored':
      return code.includes('exports.exiftool = new ExifTool();')
        ? 'module.exports=require(' + adapterRequest(file, 'image/exif.js') + ');'
        : code;
    case 'webp-converter': {
      if (!code.includes('function runWebp(tool, args)')) return code;
      const binding = adapterRequest(file, 'image/webp.js');
      return entry.endsWith('.cjs')
        ? 'module.exports=require(' + binding + ');'
        : 'export * from ' + binding + '; export {default} from ' + binding + ';';
    }
    case '@jsquash/webp':
      return code
        .replace(
          /const isServiceWorker=globalThis\.ServiceWorkerGlobalScope[^;]*;[\s\S]*?(?=var moduleOverrides=Object\.assign)/,
          'const LocalImageData=globalThis.ImageData??class ImageData{constructor(data,width,height){this.data=data;this.width=width;this.height=height}};',
        )
        .replace(
          'Emval.toHandle(emval_get_global()[name])',
          'Emval.toHandle(name==="ImageData"?LocalImageData:emval_get_global()[name])',
        );
    case 'gm': {
      const start = code.indexOf('proto._spawn = function _spawn (args, bufferOutput, callback) {');
      const end = code.indexOf('proto.args = function args ()', start);
      if (start < 0 || end < 0) return code;
      return (
        code.slice(0, start).replace("var spawn = require('cross-spawn');", '') +
        'proto._spawn = require(' +
        adapterRequest(file, 'image/command.js') +
        ').gm;\n' +
        code.slice(end)
      );
    }
    case 'imagemagick': {
      const end = code.indexOf('function parseIdentify(input)');
      return end < 0 || !code.includes('function exec2(file, args')
        ? code
        : 'var exec2 = require(' +
            adapterRequest(file, 'image/command.js') +
            ').imagemagick;\n' +
            code.slice(end);
    }
    case 'pdf-to-text':
      return code.includes('module.exports = new PDF();')
        ? 'module.exports = require(' + adapterRequest(file, 'pdf/text.js') + ').pdf;'
        : code;
    case 'pdf-text-extract':
      return code.includes('module.exports = pdfTextExtract')
        ? 'module.exports = require(' + adapterRequest(file, 'pdf/text.js') + ').extract;'
        : code;
    case 'node-poppler':
      return code.includes('module.exports.Poppler = Poppler;')
        ? 'const {Poppler}=require(' +
            adapterRequest(file, 'pdf/text.js') +
            '); module.exports = {default:Poppler,Poppler};'
        : code;
    case 'pdf-image': {
      const mark = 'exports.PDFImage = PDFImage;';
      if (!code.includes(mark) || code.includes('const phinbelPDF=')) return code;
      return code.replace(
        mark,
        () =>
          'const phinbelPDF=require(' +
          adapterRequest(file, 'pdf/render.js') +
          ');\n' +
          'Object.assign(PDFImage.prototype,{getInfo:phinbelPDF.getInfo,convertPage:phinbelPDF.convertPage,convertFile:phinbelPDF.convertFile});\n' +
          mark,
      );
    }
    case 'oxfmt':
      return code.includes('export { defineConfig, format };')
        ? 'export {defineConfig,format} from ' + adapterRequest(file, 'format.js') + ';'
        : code;
    case 'mmmagic': {
      const anchor = code.indexOf('module.exports = {');
      return anchor < 0 || !code.includes("require('../build/Release/magic')")
        ? code
        : 'var Magic=require(' + adapterRequest(file, 'magic.cjs') + ');\n' + code.slice(anchor);
    }
    case 'tree-sitter':
      return code.includes("require('node-gyp-build')(__dirname)")
        ? 'module.exports=require(' + adapterRequest(file, 'tree-sitter.cjs') + ');'
        : code;
    case '@ast-grep/napi': {
      const binding = adapterRequest(file, 'ast-grep.js');
      return code.includes('module.exports.SgRoot = nativeBinding.SgRoot')
        ? 'export * from ' + binding + '; export {default} from ' + binding + ';'
        : code;
    }
    case 'tree-sitter-typescript':
      return code.includes('node-gyp-build')
        ? 'import ts from "../../tree-sitter-typescript.wasm";import jsx from "../../tree-sitter-tsx.wasm";' +
            'import tsTypes from "../../typescript/src/node-types.json";import jsxTypes from "../../tsx/src/node-types.json";' +
            'export const typescript={name:"typescript",language:ts,nodeTypeInfo:tsTypes},tsx={name:"tsx",language:jsx,nodeTypeInfo:jsxTypes};export default {typescript,tsx};'
        : code;
    case 'tree-sitter-css':
    case 'tree-sitter-javascript':
    case 'tree-sitter-html':
    case 'tree-sitter-json':
      return code.includes('node-gyp-build')
        ? 'import language from "../../' +
            name +
            '.wasm"; import nodeTypeInfo from "../../src/node-types.json";' +
            'export const name=' +
            JSON.stringify(name.slice(12)) +
            '; export {language,nodeTypeInfo};export default {name, language, nodeTypeInfo};'
        : code;
    case 'libxmljs2':
      return code.includes("const bindings = require('./lib/bindings');")
        ? 'module.exports = require(' + adapterRequest(file, 'xml.js') + ');'
        : code;
    case 'viz.js':
      return code.replace(
        'ENVIRONMENT_IS_NODE=typeof process==="object"',
        'ENVIRONMENT_IS_NODE=false',
      );
    case 'graphviz': {
      const start = code.indexOf('Graph.prototype.render = function(type_or_options,');
      const end = code.indexOf('// Compatibility', start);
      if (start < 0 || end < 0 || !code.includes('spawn(cmd, parameters)')) return code;
      return (
        code.slice(0, start).replace(/,\s*spawn  = require\('child_process'\).spawn;/, ';') +
        'Graph.prototype.render = require(' +
        adapterRequest(file, 'graphviz.js') +
        ').render;\n' +
        code.slice(end)
      );
    }
    case 'excel-export':
      return workbook(entry, code);
    case 'node-zip':
      return code.replace('global.JSZip = JSZip;', '');
    case 'xlsx-style':
      return code
        .replace("var cpt = require('./cpt' + 'able');", 'var cpt = cptable;')
        .replace("if(typeof cptable === 'undefined') cptable = ", 'var cptable = ')
        .replace('var styles = {}; // shared styles', 'var styles = {}, style_builder, ODS;')
        .replace('; QUOTE =', '; var QUOTE =')
        .replace(/^(\s*)(_(?:hash|list)Index) =/gm, '$1var $2 =')
        .replaceAll('out.length = k;', 'out = out.slice(0, k);')
        .replace('curbuf.length = curbuf.l;', 'curbuf = curbuf.slice(0, curbuf.l);')
        .replace("require('xl' + 'sx').utils", "require('./xlsx').utils");
    case 'officegen':
      return code.replace(/ \|\| require\('readable-stream\/(?:transform|passthrough)'\)/g, '');
    case '@dsnp/parquetjs':
      return code
        .replace(/require\(['"]thrift['"]\)/g, 'require("thrift/lib/nodejs/lib/thrift/browser.js")')
        .replace('require("fs")', 'require("node:fs")');
    case 'lindera':
      return code.includes('module.exports.CharacterFilter = nativeBinding.CharacterFilter')
        ? 'module.exports = require(' + adapterRequest(file, 'nlp/filters.js') + ');'
        : code;
    case 'tokenizers':
      return code.includes('module.exports.Tokenizer = nativeBinding.Tokenizer')
        ? 'module.exports = require(' + adapterRequest(file, 'nlp/tokenizers.js') + ');'
        : code;
    case '@huggingface/transformers': {
      if (
        !code.includes('var _default = new Random();') ||
        !code.includes('var rng = new Random();')
      )
        return code;
      return code
        .replace('var _default = new Random();', 'var _default;')
        .replace(
          /_default\.(seed|random|gauss|shuffle|choices)\.bind\(_default\)/g,
          '(...args)=>(_default??=new Random()).$1(...args)',
        )
        .replace('var rng = new Random();', 'var rng;')
        .replace('rng._int32()', '(rng??=new Random())._int32()');
    }
    case 'kuromojin':
      return kuromojin(entry, code, assets);
    case 'kuromoji': {
      const start = code.indexOf('var loader = new DictionaryLoader(this.dic_path);');
      const end = code.indexOf('\n};', start);
      if (
        start < 0 ||
        end <= start ||
        !code.includes('TokenizerBuilder.prototype.build = function')
      )
        return code;
      return (
        code
          .slice(0, start)
          .replace('var DictionaryLoader = require("./loader/NodeDictionaryLoader");', '')
          .replace('var Tokenizer = require("./Tokenizer");', '') +
        'require(' +
        adapterRequest(file, 'nlp/tokenizer.cjs') +
        ')(this.dic_path,callback);' +
        code.slice(end)
      );
    }
    case 'kuroshiro-analyzer-kuromoji':
      return code.replace(
        'require.resolve("kuromoji").replace(/src(?!.*src).*/, "dict/")',
        '"node_modules/kuromoji/dict/"',
      );
    case 'sass':
      return dartSass(code);
    case 'sass-embedded':
      return code.includes('var compile_1 = require("./src/compile");')
        ? 'module.exports = require(' + adapterRequest(file, 'portable/sass.cjs') + ');'
        : code;
    case 'serialize-javascript': {
      const start = code.indexOf('var UID                 = generateUID();');
      const end = code.indexOf('\n', code.indexOf('var PLACE_HOLDER_REGEXP = new RegExp('));
      const at = 'module.exports = function serialize(obj, options) {';
      if (start < 0 || end <= start || code.indexOf(at) < end) return code;
      const setup = code.slice(start, end);
      return (code.slice(0, start) + code.slice(end)).replace(at, () => at + '\n' + setup);
    }
    case 'happy-dom': {
      if (!code.includes('export default new Script(')) return code;
      const fields = [...code.matchAll(/^this\.(\w+) = globalThis\.\1;$/gm)].map((m) => m[1]);
      if (!fields.includes('Array') || !fields.includes('Function') || !fields.includes('Date'))
        return code;
      // Only install intrinsic values on the new window. Do not pass it
      // the host global object or attempt to execute document scripts.
      return (
        'export default {runInContext(w){for(const name of ' +
        JSON.stringify(fields) +
        '){if(name==="eval")continue;w[name]=["global","GLOBAL","root"].includes(name)?w:globalThis[name];}}};'
      );
    }
    case 'posthtml-expressions':
      if (!code.includes("const vm = require('vm')")) return code;
      return code
        .replace(
          "require('vm')",
          () => 'require(' + adapterRequest(file, 'compilers/expressions.js') + ')',
        )
        .replace('vm.createContext({ module })', 'vm.createContext({})');
    case 'docx-templates':
      if (!code.includes('var vm_1 = __importDefault(require("vm"));')) return code;
      return code
        .replace(
          'require("vm")',
          () => 'require(' + adapterRequest(file, 'compilers/expressions.js') + ')',
        )
        .replace(
          "new vm_1.default.Script(code !== null && code !== void 0 ? code : '')",
          "code??''",
        )
        .replace('script.runInContext(context)', 'vm_1.default.runInContext(script,context)')
        .replace(
          "new Function('with(this) { return eval(__code__); }')",
          'function(){return vm_1.default.runInContext(this.__code__,this)}',
        );
    case '@vanilla-extract/integration':
      return code.replace(
        "var evalCode = require('eval');",
        () =>
          'var evalCode=function(source,file,scope){return require(' +
          adapterRequest(file, 'modules/load.js') +
          ').fromString("const __adapter__=require(\'phinbel:adapter\');\\n"+source,file,{bindings:{' +
          '"phinbel:adapter":scope.__adapter__,"@vanilla-extract/css/adapter":adapter,' +
          '"@vanilla-extract/css":require("@vanilla-extract/css"),' +
          '"@vanilla-extract/css/fileScope":require("@vanilla-extract/css/fileScope")}});};',
      );
    case 'jison':
      return code.replaceAll(
        'setMixin[e].name = e;',
        'Object.defineProperty(setMixin[e],"name",{value:e,configurable:true});',
      );
    case 'liquid-node':
      if (!code.includes('copyErrors = (function(_this)')) return code;
      return code.replace(
        /}\)\.then\(function\(result\) \{\s*this\.errors = context\.errors;\s*return result;\s*}, function\(error\) \{\s*this\.errors = context\.errors;\s*throw error;\s*}\);/,
        '}).then(copyErrors, error=>{copyErrors();throw error;});',
      );
    case 'html-docx-js': {
      if (entry === 'build/internal.js')
        return code.replace(
          /fs\.readFileSync\(__dirname \+ '\/assets\/([\w.]+)'\)/g,
          (original, name) =>
            ['content_types.xml', 'rels.xml', 'document.xml.rels'].includes(name)
              ? assets.text('build/assets/' + name)
              : original,
        );
      const fields =
        entry === 'build/templates/document.js'
          ? 'width,height,orient,margins'
          : entry === 'build/templates/mht_document.js'
            ? 'htmlSource,contentParts'
            : 'contentType,contentEncoding,contentLocation,encodedContent';
      return code.replace('with (obj) {', '{const {' + fields + '}=obj;');
    }
    case 'haml': {
      const start = code.indexOf('function execute(js, self, locals) {');
      const end = code.indexOf('Haml = function Haml(haml, config) {');
      if (start < 0 || end <= start || !code.includes('with(locals || {})')) return code;
      const adapter = adapterRequest(file, 'generated.js');
      return (
        code.slice(0, start) +
        'function execute(js,self,locals){try{return require(' +
        adapter +
        ').compile("locals","html_escape","with(locals||{}){return ("+js+");}").call(self,locals,html_escape);}catch(e){return "<pre class=\\"error\\">"+html_escape(e.stack)+"</pre>";}}\n' +
        code
          .slice(end)
          .replace('new Function("locals",', () => 'require(' + adapter + ').compile("locals",')
      );
    }
    case 'haml-coffee': {
      if (!code.includes("module.exports = require('./src/hamlc');")) return code;
      const compiler = assets.read('dist/compiler/hamlcoffee.js').toString('utf8');
      if (
        !compiler.includes('require.define("/hamlc.coffee"') ||
        !compiler.includes('CoffeeScript = window.CoffeeScript;')
      )
        return code;
      return (
        'const coffee=require("coffee-script"),generate=require(' +
        adapterRequest(file, 'generated.js') +
        ').compile;\n' +
        'module.exports=(function(){\n' +
        compiler
          .replaceAll('CoffeeScript = window.CoffeeScript;', 'CoffeeScript = coffee;')
          .replaceAll("CoffeeScript = require('coffee-script');", 'CoffeeScript = coffee;')
          .replaceAll('new Function(CoffeeScript.compile(', 'generate(CoffeeScript.compile(') +
        '\nreturn require("/hamlc.coffee");})();'
      );
    }
    case 'sqlite3': {
      const start = code.indexOf('sqlite3.cached = {');
      const end = code.indexOf('const Database = sqlite3.Database;');
      const binding = "require('./sqlite3-binding.js')";
      if (start < 0 || end <= start || !code.includes(binding)) return code;
      const head = code
        .slice(0, start)
        .replace(binding, () => 'require(' + adapterRequest(file, 'sqlite/async.cjs') + ')');
      return (
        head +
        'sqlite3.cached={Database:function(...args){return new Database(...args);}};\n' +
        code.slice(end)
      );
    }
    case '@mapbox/mbtiles':
      return code.replace("fs.readFileSync(path.join(__dirname, './schema.sql'), 'utf8')", () =>
        assets.text('lib/schema.sql'),
      );
    case 'iconv-lite': {
      if (
        !code.includes('require("./streams")(iconv);') ||
        !code.includes('require("./extend-node")(iconv);')
      )
        return code;
      for (const name of ['streams', 'extend-node']) {
        const text = assets.read('lib/' + name + '.js').toString('utf8');
        if (!text.includes('module.exports = function')) return code;
        code = code.replace(
          'require("./' + name + '")(iconv);',
          () => '(function(module){\n' + text + '\nreturn module.exports;})({})(iconv);',
        );
      }
      return code;
    }
    case 'dtrace-provider': {
      const start = code.indexOf("var builds = ['Release', 'default', 'Debug'];");
      const end = code.indexOf('if (!DTraceProvider) {');
      if (start < 0 || end <= start || !code.includes('DTraceProvider = DTraceProviderStub;'))
        return code;
      return (
        code.slice(0, start) +
        'var err = new Error("DTrace probes require a native DTrace provider");\n' +
        code.slice(end)
      );
    }
    case 'later':
      if (!code.includes('require(process.env[\'LATER_COV\'] ? "./later-cov" : "./later");'))
        return code;
      return assets
        .read('later.js')
        .toString('utf8')
        .replace(/^later = function/, 'module.exports = function');
    case 'swagger-ui-dist':
      return swaggerPath(code, assets);
    case 'swagger-ui-express':
      return code.replace(
        'return express.static(getAbsoluteSwaggerFsPath(), opts)',
        'return (req,res,next)=>express.static(getAbsoluteSwaggerFsPath(),opts)(req,res,next)',
      );
    case 'typeorm':
      if (!code.includes('require("./data-source/DataSource")')) return code;
      return code.replaceAll('require("./', 'require("../');
    case 'app-root-path':
      return code.replace("require('path').dirname(require.main.filename)", '"/bundle"');
    case 'swagger-typescript-api':
      return templates(code, entry, assets);
    case 'ts-json-schema-generator':
      return code.includes('const ownsProgram = !config.tsProgram;')
        ? 'module.exports = require(' + adapterRequest(file, 'compilers/schema.cjs') + ');'
        : code;
    case '@typescript/twoslash':
      if (!code.includes('require(pa + "th")')) return code;
      return code
        .replace('require(pa + "th")', 'require("node:path")')
        .replace(
          'target: ts.ScriptTarget.ES2016,',
          'target: ts.ScriptTarget.ES2016, ...(ts.versionMajorMinor.split(".")[0]==="6"?{ignoreDeprecations:"6.0"}:{}),',
        )
        .replace(
          'require("lz-string")',
          () => 'require(' + adapterRequest(file, 'compilers/lz-string.cjs') + ')',
        )
        .replace(
          'require("typescript")',
          () => 'require(' + adapterRequest(file, 'compilers/ts6.cjs') + ')',
        );
    case '@typescript/vfs':
      return code
        .replace('require(String.fromCharCode(112, 97, 116, 104))', 'require("node:path")')
        .replace('require(String.fromCharCode(102, 115))', 'require("node:fs")')
        .replace(
          'var tsLib = path.dirname(require.resolve("typescript"));',
          'var tsLib=path.dirname(ts.sys.getExecutingFilePath());',
        );
    case 'rollup-plugin-dts':
      if (
        !code.includes('function loadTypeScript() {') ||
        !code.includes('ts = require$1("typescript");')
      )
        return code;
      return code
        .replace('ts = require$1("typescript");', 'ts = require("typescript");')
        .replace(
          'return require$1("@typescript/typescript6");',
          () => 'return require(' + adapterRequest(file, 'compilers/ts6.cjs') + ');',
        );
    case 'esbuild-runner': {
      const start = code.indexOf('if (!fs_1.default.existsSync(tmpPath))');
      const end = code.indexOf('exports.default = { get: get, clear: clear, tmpPath: tmpPath };');
      if (start < 0 || end <= start || !code.includes('function get(filename, transpiler)'))
        return code;
      return (
        code.slice(0, start) +
        'function get(_, transpiler) {return transpiler()} function clear(){}\n' +
        code.slice(end)
      );
    }
    case '@esbuild-kit/core-utils':
      return code.replace('process.env.ESBK_DISABLE_CACHE?new Map:new SA', '{get(){},set(){}}');
    case 'esbuild':
      return code.includes('var esbuildCommandAndArgs = ') &&
        code.includes('require("child_process")')
        ? 'module.exports=require(' + adapterRequest(file, 'compilers/esbuild.cjs') + ');'
        : code;
    case 'esbuild-wasm':
      return esbuildWasm(entry, file, code, track);
    case 'node-lmdb':
      return code.includes("require('node-gyp-build')(__dirname)")
        ? 'module.exports = require(' + adapterRequest(file, 'level/node-lmdb.cjs') + ');'
        : code;
    case 'ordered-binary': {
      // Preserve the original UTF-8 decoder (including surrogate pairs),
      // cursor and bounds handling. Only the unrolled reader needs eval.
      const builder = code.indexOf('function makeStringBuilder() {');
      const decoder = code.indexOf('\nlet pendingSurrogate', builder);
      const reader = code.indexOf('\nconst readString =\n', decoder);
      const safe = code.indexOf('\nfunction readStringSafely(source, end) {', reader);
      if (
        builder < 0 ||
        decoder < 0 ||
        reader < 0 ||
        safe < 0 ||
        !code.slice(decoder, reader).includes('function finishUtf8(byte1, src) {') ||
        !code.slice(reader, safe).includes('eval(makeStringBuilder())')
      )
        return code;
      return (
        code.slice(0, builder) +
        code.slice(decoder, reader) +
        `
function readString(source) {
  let result = '';
  for (;;) {
    let unit = source[position++];
    if (unit === undefined || unit < 4) return result;
    if (unit === 4) unit = source[position++];
    else if (unit >= 0x80) unit = finishUtf8(unit, source);
    result += fromCharCode(unit);
  }
}
` +
        code.slice(safe)
      );
    }
    case 'lmdb': {
      const create = adapterRequest(file, 'level/lmdb.cjs');
      if (entry.endsWith('.cjs')) {
        return code.includes("require('node-gyp-build-optional-packages')")
          ? 'const db=require(' +
              create +
              ") (require('ordered-binary'),require('msgpackr')); module.exports=Object.assign({default:db},db);"
          : code;
      }
      if (!code.includes("from './native.js'")) return code;
      return (
        'import create from ' +
        create +
        ";import * as ordered from 'ordered-binary'; import * as messages from 'msgpackr';" +
        'const db=create(ordered,messages);export default db;export const {open,ABORT,IF_EXISTS,compareKeys,compareKey,keyValueToBuffer,bufferToKeyValue}=db;'
      );
    }
    case 'classic-level':
    case 'leveldown':
      return code.includes("const binding = require('./binding')")
        ? 'module.exports = require(' +
            adapterRequest(file, name === 'leveldown' ? 'level/down.cjs' : 'level/classic.cjs') +
            ');'
        : code;
    case 'pouchdb':
    case 'pouchdb-node':
      // Worker requests can concurrently open different data at the same path.
      // Never share the LevelUP connection or its listeners across requests.
      if (
        !code.includes('\nvar dbStores = new Map();') ||
        !code.includes('var levelChanges = new Changes();') ||
        !code.includes('function LevelPouch(opts, callback) {') ||
        !code.includes('prepareForDestruction(this);')
      )
        return code;
      return code
        .replace('\nvar dbStores = new Map();', '')
        .replace('var levelChanges = new Changes();', '')
        .replace(
          'function LevelPouch(opts, callback) {',
          '$&\n  var dbStores = new Map();\n  var levelChanges = new Changes();',
        )
        .replace('prepareForDestruction(this);', "if (this.adapter !== 'leveldb') $&");
    case 'proper-lockfile': {
      const host = "require('graceful-fs')";
      if (!code.includes(host)) return code;
      const result = code.replace(
        host,
        () => 'require(' + adapterRequest(file, 'watch/lock.cjs') + ')',
      );
      if (entry !== 'lib/lockfile.js') return result;
      // Two requests may hold different files with exactly the same /tmp
      // path. Address the package's timer table by the marker's instance ID.
      return result
        .replace("const onExit = require('signal-exit');", '')
        .replace(/\/\/ Remove acquired locks on exit[^]*?(?=module\.exports\.lock = lock;)/, '')
        .replace(
          'const locks = {};',
          'const locks = Object.create(null);\n' +
            'function lockId(file,options){return options.fs.lockId?.(getLockFile(file,options))??file;}',
        )
        .replace(
          'if (locks[file] === lock) {\n        delete locks[file];',
          'if (locks[lock.instanceId] === lock) {\n        delete locks[lock.instanceId];',
        )
        .replace(
          'const lock = locks[file] = {',
          'const instanceId=lockId(file,options);const lock = locks[instanceId] = {instanceId,',
        )
        .replaceAll('locks[file]', 'locks[lockId(file,options)]');
    }
    case '@node-rs/jieba': {
      const path = adapterRequest(file, 'jieba/index.js');
      if (entry === 'dict.js') {
        if (!code.includes("fs.readFileSync(join(__dirname, 'dict.txt'))")) return code;
        const assets = packageAssets(file, entry, track);
        // Do not inflate an unused multi-megabyte dictionary. Named exports also
        // let the bundler remove the unreferenced IDF or word data entirely.
        return ['dict', 'idf']
          .map(
            (key) =>
              'export const ' +
              key +
              ' = /* @__PURE__ */ (()=>Buffer.from(' +
              assets.bytes(key + '.txt', 7 * 1024 * 1024) +
              '))();',
          )
          .join('\n');
      }
      if (entry === 'browser.js') return code.replace("'@node-rs/jieba-wasm32-wasi'", () => path);
      return code.includes('module.exports = nativeBinding')
        ? 'module.exports=require(' + path + ');'
        : code;
    }
    case 'nodejieba': {
      if (!code.includes('function getNodejieba()')) return code;
      const load = (key: string, file: string) =>
        key +
        ':()=>' +
        'new Uint8Array(' +
        assets.bytes('submodules/cppjieba/dict/' + file, 7 * 1024 * 1024) +
        ')';
      const defaults = [
        load('dict', 'jieba.dict.utf8'),
        load('userDict', 'user.dict.utf8'),
        load('idfDict', 'idf.utf8'),
        load('stopWordDict', 'stop_words.utf8'),
      ];
      return (
        'module.exports=require(' +
        adapterRequest(file, 'jieba/node.js') +
        ').create({' +
        defaults.join(',') +
        '});'
      );
    }
    case 'vite':
      return code
        .replace('isCaseInsensitiveFS = testCaseInsensitiveFS()', 'isCaseInsensitiveFS = false')
        .replaceAll('__require("picomatch")', 'pm');
    case 'vite-node': {
      const target = 'vm.runInThisContext(code, options)(...Object.values(context))';
      return code
        .replace(
          target,
          () =>
            'phinbelViteModule(...Object.keys(context), "\'use strict\';{"+transformed+"\\n}")(...Object.values(context))',
        )
        .replace('async runModule(context, transformed) {', (start) =>
          code.includes(target)
            ? start +
              '\n const {compileAsync:phinbelViteModule}=require(' +
              adapterRequest(file, 'generated.js') +
              ');'
            : start,
        );
    }
    case 'rolldown': {
      if (entry === 'dist/shared/parse-KlP_IyXh.mjs' && code.includes('function wrap(result)'))
        return (
          'export {parseSync as n,parse as t} from ' +
          adapterRequest(file, 'compilers/parse.js') +
          ';'
        );
      const start = code.indexOf('var __require = /* #__PURE__ */');
      const wrapper = code.indexOf('var require_webcontainer_fallback');
      const end = code.indexOf('export { __toESM as i,');
      const i = start >= 0 ? start : wrapper;
      if (i < 0 || end <= i || !code.includes('var require_binding =')) return code;
      return (
        code.slice(0, i) +
        'var require_binding = () => require(' +
        adapterRequest(file, 'compilers/rolldown.cjs') +
        ');\n' +
        code.slice(end)
      );
    }
    case '@tailwindcss/oxide':
      return code.includes('module.exports.Scanner = nativeBinding.Scanner')
        ? 'module.exports = require(' + adapterRequest(file, 'compilers/oxide.js') + ');'
        : code;
    case '@tailwindcss/node':
      return code
        .replace('if(!process.versions.bun)if(F.registerHooks)', 'if(false)if(F.registerHooks)')
        .replace('process.versions.bun||(se.registerHooks?', 'true||(se.registerHooks?');
    case 'lightningcss':
      return code.includes('module.exports.transform = wrap(native.transform);') ||
        (version === '1.31.1' &&
          code.includes('process.env.CSS_TRANSFORMER_WASM') &&
          code.includes('module.exports.composeVisitors ='))
        ? 'module.exports=require(' + adapterRequest(file, 'compilers/lightningcss.js') + ');\n'
        : code;
    case 'rollup':
      return code.includes('module.exports.parseAsync = parseAsync;')
        ? 'module.exports=require(' +
            adapterRequest(
              file,
              version === '4.71.1' ? 'compilers/rollup-4.cjs' : 'compilers/rollup.cjs',
            ) +
            ');\n'
        : code;
    case '@swc/core':
      if (!code.includes('fallbackBindings = require("@swc/wasm");')) return code;
      return code
        .replace(
          'var binding_1 = require("./binding");',
          () => 'var binding_1 = require(' + adapterRequest(file, 'compilers/swc.cjs') + ');',
        )
        .replace(
          /let fallbackBindings;\nconst bindings = \(\(\) => \{[\s\S]*?\n\}\)\(\);/,
          'const bindings=undefined, fallbackBindings=binding_1;',
        );
    case 're2':
      return code.includes("require('./build/Release/re2.node')")
        ? 'module.exports=require(' + adapterRequest(file, 'compilers/re2.cjs') + ');\n'
        : code;
    case 'tiktoken-node': {
      if (!code.includes('let nativeBinding = undefined')) return code;
      const target = adapterRequest(file, 'compilers/tiktoken.js');
      return entry.endsWith('.mjs')
        ? 'export {default} from ' + target + ';\n'
        : 'module.exports=require(' + target + ').default;\n';
    }
    case '@css-inline/css-inline':
      return code.includes('module.exports.inline = nativeBinding.inline')
        ? 'module.exports=require(' + adapterRequest(file, 'compilers/inline.js') + ');\n'
        : code;
    case 'pdfjs-dist':
    case 'pdf-parse':
      return entry.endsWith('/pdf.worker.mjs') ? pdfWorker(code) : pdfReader(name, code, assets);
    case 'pdf-to-img':
    case 'pdf-to-png-converter':
      return pdfFiles(name, code);
    case 'pdf-parse-new':
      return code.replace(
        "module.exports.markdownRenderModule = require.resolve('./lib/markdown-render-page.js');",
        'Object.defineProperty(module.exports,"markdownRenderModule",{enumerable:true,get(){return require.resolve("./lib/markdown-render-page.js");}});',
      );
    case '@jimp/plugin-print':
      return code.replace(
        '"".concat(__dirname, "/../")',
        JSON.stringify('/bundle/node_modules/@jimp/plugin-print'),
      );
    case '@resvg/resvg-js':
      return code.includes("require('./js-binding.js')")
        ? 'module.exports=require(' + adapterRequest(file, 'image/resvg.js') + ');\n'
        : code;
    case '@canvas/image':
      return code.includes('function imageFromBuffer (buffer)')
        ? 'module.exports=require(' + adapterRequest(file, 'image/canvas.js') + ').images();\n'
        : code;
    case 'canvas':
    case 'skia-canvas':
    case '@napi-rs/canvas': {
      const geometry =
        name === 'canvas'
          ? './lib/DOMMatrix'
          : name === 'skia-canvas'
            ? './classes/geometry'
            : './geometry';
      const match = entry.endsWith('browser.js')
        ? "document.createElement('canvas')"
        : name === 'canvas'
          ? "require('./lib/canvas')"
          : name === 'skia-canvas'
            ? "require('./classes/canvas')"
            : "require('./js-binding')";
      if (!code.includes(match)) return code;
      return (
        'module.exports=require(' +
        adapterRequest(file, 'image/canvas.js') +
        ').backend(require("' +
        geometry +
        '"),' +
        JSON.stringify(name) +
        ');\n'
      );
    }
    case 'speedometer':
      if (!code.includes('var timer = setInterval(inc,')) return code;
      return code
        .replace(
          /var tick = 1\nvar maxTick = 65535[\s\S]*?if \(timer.unref\) timer.unref\(\)/,
          'var maxTick = 65535, resolution = 4\nfunction readTick(){ return Math.floor(Date.now()*resolution/1000) & maxTick }',
        )
        .replace('var last = (tick-1)', 'var last = (readTick()-1)')
        .replace(
          '    var dist = (tick - last)',
          '    var tick = readTick()\n    var dist = (tick - last)',
        );
    case 'postcss-url':
      return code.replace(
        'return require(`../type/${mode}`);',
        'return ({rebase:()=>require("../type/rebase"),inline:()=>require("../type/inline"),copy:()=>require("../type/copy"),custom:()=>require("../type/custom")})[mode]();',
      );
    case 'stylelint-config-standard':
      return code.replace(
        "export default {\n\textends: 'stylelint-config-recommended',\n\trules: {",
        "import recommended from 'stylelint-config-recommended';\nexport default {\n ...recommended, rules: { ...recommended.rules,",
      );
    case 'prismjs': {
      const find = /const pathToLanguage = '\.\/prism-' \+ lang;[\s\S]*?require\(pathToLanguage\);/;
      if (!find.test(code)) return code;
      const data = JSON.parse(assets.read('components.json').toString('utf8'));
      const languages = Object.keys(data.languages).filter(
        (id) => id !== 'meta' && /^[a-z0-9-]+$/i.test(id),
      );
      const map = languages
        .map((id) => JSON.stringify(id) + ':()=>require("./prism-' + id + '.js")')
        .join(',');
      return code
        .replace(find, () => 'if(!loadedLanguages.has(lang)) phinbelLanguages[lang]();')
        .replace(
          'const loadedLanguages = new Set();',
          () =>
            'const loadedLanguages = new Set();\nconst phinbelLanguages={__proto__:null,' +
            map +
            '};',
        );
    }
    case 'pdfkit':
    case 'pdfmake':
      return standardFonts(name, code, assets);
    case 'svgdom':
      return svgFonts(entry, code, assets);
    case 'js-md5':
      return code
        .replace("require('buffer').Buffer", "require('node:buffer').Buffer")
        .replace("require('crypto')", "require('node:crypto')");
    case 'queue-async':
      return code.replace(/\bawait(?= = |\(|\.apply)/g, 'onDone');
    case '@eslint/eslintrc':
      return code.replace(
        'pathToFileURL(__filename)',
        'pathToFileURL(' + JSON.stringify(bundled) + ')',
      );
    case 'webpack':
      if (entry === 'lib/html/HtmlModulesPlugin.js')
        return code.replace(
          'new URL("./favicon.svg", pathToFileURL(__filename))',
          () =>
            'new URL("data:image/svg+xml;base64,' +
            assets.read('lib/html/favicon.svg').toString('base64') +
            '")',
        );
      if (entry === 'lib/devtool/SourceMapDevToolPlugin.js')
        return code
          .replace('require.resolve("./stringifySourcesContent")', 'null')
          .replace(
            'const THREAD_SOURCES_CONTENT_SIZE = 256 * 1024;',
            'const THREAD_SOURCES_CONTENT_SIZE = Infinity;',
          );
      // There is no watchpack installation directory for a filesystem snapshot.
      if (entry === 'lib/config/defaults.js')
        return code
          .replaceAll('require.resolve("watchpack")', '""')
          .replace(
            'path.resolve(__dirname, "..") + path.sep',
            '"/bundle/node_modules/webpack/lib/"',
          );
      return code.replace(
        'path.join(__dirname, "..", path.sep)',
        '"/bundle/node_modules/webpack/lib/"',
      );
    case 'fs-extra':
      return code
        .replace(
          'fs.rm(path, { recursive: true, force: true }, callback)',
          'fs.rm(path, { recursive: true, force: true }, err => callback(err?.code === "ENOENT" ? null : err))',
        )
        .replace(
          '  fs.rmSync(path, { recursive: true, force: true })',
          '  try { fs.rmSync(path, { recursive: true, force: true }) } catch (e) { if (e.code !== "ENOENT") throw e }',
        );
    case 'compressing':
      return code.replace(
        /fs\.createWriteStream\(destFilePath, \{\s+flags: NO_FOLLOW_WRITE_FLAGS,\s+mode: opts.mode \|\| header.mode,\s+\}\)/,
        '(() => { const fd = fs.openSync(destFilePath, NO_FOLLOW_WRITE_FLAGS, opts.mode || header.mode); ' +
          'try { return fs.createWriteStream(destFilePath, {fd, autoClose:true}); } catch(e) { fs.closeSync(fd); throw e; } })()',
      );
    case '@graphql-tools/load-files': {
      // Re-root absolute patterns for workerd's relative-only glob. Preserve
      // the original cwd when producing relative results and keep exclusions.
      const anchor = 'async function collectGlobMatches(pattern, options, onlyFiles) {';
      if (!code.includes(anchor) || !code.includes('globAsync(pattern, options)')) return code;
      return code
        .replace('globAsync(pattern, options)', 'globAsync(...phinbelGlob(pattern, options))')
        .replace('globSync(pattern, options)', 'globSync(...phinbelGlob(pattern, options))')
        .replaceAll('paths.push(toPath(entry))', 'paths.push(phinbelMatchedPath(pattern, entry))')
        .replaceAll('paths.push(toPath(file))', 'paths.push(phinbelMatchedPath(pattern, file))')
        .replace(
          anchor,
          () =>
            'function phinbelGlob(pattern, options) {\n' +
            '  if (!isAbsolute(pattern)) return [pattern, options];\n' +
            '  const exclude=options.exclude?.map(p=>isAbsolute(p)?p.slice(1):p);\n' +
            '  return [pattern.slice(1), {...options,cwd:"/",exclude}];\n}\n' +
            'function phinbelMatchedPath(pattern, entry){const path=toPath(entry); return isAbsolute(pattern)?resolve("/",path):path;}\n' +
            anchor,
        );
    }
    case '@mapbox/node-pre-gyp': {
      const commands = [
        'clean',
        'install',
        'reinstall',
        'build',
        'rebuild',
        'package',
        'testpackage',
        'publish',
        'unpublish',
        'info',
        'testbinary',
        'reveal',
        'configure',
      ];
      const loader =
        '({' +
        commands.map((cmd) => JSON.stringify(cmd) + ':()=>require("./' + cmd + '.js")').join(',') +
        '})';
      return code
        .replace("require('./' + command)", loader + '[command]()')
        .replace("require('./' + c)", loader + '[c]()');
    }
    case '@babel/eslint-parser':
      return code.replace(
        'const babelParser = require$1(require$1.resolve("@babel/parser", {\n  paths: [require$1.resolve("@babel/core/package.json")]\n}));',
        'import * as babelParser from "@babel/parser";',
      );
    case 'bookshelf':
      return code.replace(
        "if (!knex || knex.name !== 'knex') {",
        "if (typeof knex !== 'function' || !knex.client || typeof knex.queryBuilder !== 'function') {",
      );
    case '@hono/node-server':
      return code.replace(
        'options.overrideGlobalObjects !== false && global.Request !== Request$1',
        'options.overrideGlobalObjects === true && global.Request !== Request$1',
      );
    case '@opentelemetry/context-async-hooks':
      return code.replace(
        'this._asyncLocalStorage.disable();',
        'this._asyncLocalStorage = new ' +
          (entry.endsWith('.mjs') ? '' : 'async_hooks.') +
          'AsyncLocalStorage();',
      );
    case 'light-my-request': {
      const ctor =
        'function Response (req, onEnd, reject) {\n  http.ServerResponse.call(this, req)';
      const inherit = 'util.inherits(Response, http.ServerResponse)';
      if (!code.includes(ctor) || !code.includes(inherit)) return code;
      return code
        .replace(
          ctor,
          'class Response extends http.ServerResponse { constructor(req,onEnd,reject) { super(req);',
        )
        .replace(inherit, '}');
    }
    case 'superagent':
      return code.replace(
        'this.req = module_.request(options);',
        () =>
          'this.req = !this._enableHttp2 && this._server && protocol==="http:" && options.host==="127.0.0.1" && Number(options.port)===this._server.address()?.port ? new (require(' +
          adapterRequest(file, 'local-request.cjs') +
          '))(Number(options.port),options) : module_.request(options);',
      );
    case 'eslint-module-utils':
      return code.replace(
        "!fs.existsSync(path.join(__dirname.toUpperCase(), 'reSOLVE.js'))",
        "!fs.existsSync('/BUNDLE')",
      );
    case 'sequelize':
      if (entry.endsWith('/hstore.js'))
        return code
          .replace(
            'const hstore = require("pg-hstore")({ sanitize: true });',
            'function load(){try{return require("pg-hstore")({sanitize:true});}catch(cause){throw new Error("Postgres HSTORE needs the pg-hstore package",{cause});}}',
          )
          .replace('return hstore.stringify(data);', 'return load().stringify(data);')
          .replace('return hstore.parse(value);', 'return load().parse(value);');
      return code.replace(
        'return require(moduleName);',
        'if (moduleName === "pg") return require("pg");\n      throw new Error("Provide dialectModule for " + moduleName + " in Workers");',
      );
    case 'mammoth':
      return code.replace(
        'if (options.arrayBuffer) {\n        return promises.resolve(zipfile.openArrayBuffer(options.arrayBuffer));',
        'if (options.arrayBuffer || options.buffer) {\n        return promises.resolve(zipfile.openArrayBuffer(options.arrayBuffer || options.buffer));',
      );
    case 'wavefile':
      return code.includes('export class WaveFile extends WaveFileConverter') &&
        !code.includes('export default')
        ? code + '\nexport default { WaveFile };\n'
        : code;
    case 'dustjs-linkedin': {
      if (
        !code.includes('dust.loadSource = function(source) {') ||
        !code.includes('return eval(source);')
      )
        return code;
      const compiler = adapterRequest(file, 'generated.js');
      return (
        code.replace(
          'return eval(source);',
          () => 'return require(' + compiler + ').compile("dust", "return "+source)(dust);',
        ) + "\nrequire('./compiler');\n"
      );
    }
    case 'unicorn-magic':
      return code.includes('export async function delay(') && !code.includes('traversePathUp')
        ? code + "\nexport {toPath, rootDirectory, traversePathUp} from './node.js';\n"
        : code;
    case 'libheif-js':
      return code.replace('Y8=__dirname+"/"', 'Y8="./"');
    case '@keyv/sqlite': {
      const start = code.indexOf('case "node:sqlite": {');
      const end = code.indexOf('default: throw new Error(', start);
      if (start < 0 || end < start || !code.slice(start, end).includes('case "bun:sqlite": {'))
        return code;
      return (
        code.slice(0, start) +
        code
          .slice(end)
          .replace(
            'const candidates = typeof Bun !== "undefined" ? ["bun:sqlite", "better-sqlite3"] : ["node:sqlite", "better-sqlite3"];',
            'const candidates = ["better-sqlite3"];',
          )
      );
    }
    case '@libsql/client': {
      const first = 'function _createClient(config) {\n    if (config.scheme === "ws"';
      if (!code.includes(first)) return code;
      const esm = entry.startsWith('lib-esm/');
      return (
        (esm ? 'import { _createClient as phinbelLocal } from "./sqlite3.js";\n' : '') +
        code.replace(
          first,
          'function _createClient(config) {\n    if (config.scheme === "file") return ' +
            (esm ? 'phinbelLocal' : 'require("./sqlite3.js")._createClient') +
            '(config);\n    if (config.scheme === "ws"',
        )
      );
    }
    case 'lz4':
      if (entry === 'build/lz4.js')
        return code.startsWith('require=(function(){')
          ? "module.exports = require('../lib/lz4.js');"
          : code;
      return code.replace(
        "exports.utils = require('./utils')",
        "exports.utils = require('./utils-js')",
      );
    case 'swig-templates':
      return code.replace(
        'if (obj.hasOwnProperty(key)) {\n        target[key] = obj[key]',
        'if (obj.hasOwnProperty(key) && Object.getOwnPropertyDescriptor(target, key)?.writable !== false) {\n        target[key] = obj[key]',
      );
    case '@redocly/openapi-core':
      return code.replace('const fs_1 = require("fs");', 'const fs_1 = require("node:fs");');
    case 'ts-jest':
      if (entry === 'dist/utils/importer.js')
        return code
          .replace(
            'let requireModule = (mod) => require(mod);',
            'let requireModule = (mod) => mod === "typescript" ? require("typescript") : require(mod);',
          )
          .replace(
            'let resolveModule = (mod) => require.resolve(mod, { paths: [process.cwd(), __dirname] });',
            'let resolveModule = (mod) => { if (mod === "typescript") return mod; throw new Error("Cannot dynamically resolve " + mod + " in a Worker"); };',
          );
      return code.replace(
        "(0, fs_1.readFileSync)((0, path_1.resolve)(__dirname, '../../../.ts-jest-digest'), 'utf8')",
        () => assets.text('.ts-jest-digest'),
      );
    case 'prettier': {
      // Include the actual parser modules before caller-provided plugins so
      // custom printers and parsers retain precedence.
      const arg = entry.endsWith('.mjs') ? 'o' : 'u';
      const original = 'plugins:Array.isArray(' + arg + ')?' + arg + ':Object.values(' + arg + ')';
      if (!code.includes(original) || !code.includes('function Fe(t,e=1){return async(...r)=>'))
        return code;
      const plugins = [
        'estree',
        'babel',
        'typescript',
        'acorn',
        'angular',
        'flow',
        'glimmer',
        'graphql',
        'html',
        'markdown',
        'meriyah',
        'postcss',
        'yaml',
      ];
      const imports = plugins.map((plugin, i) =>
        entry.endsWith('.mjs')
          ? 'import * as phinbelPlugin' + i + ' from "./plugins/' + plugin + '.mjs";'
          : 'const phinbelPlugin' + i + ' = require("./plugins/' + plugin + '.js");',
      );
      return (
        imports.join('\n') +
        '\n' +
        code.replace(
          original,
          'plugins:[' +
            plugins.map((_, i) => 'phinbelPlugin' + i).join(',') +
            ',...(' +
            original.slice(8) +
            ')]',
        )
      );
    }
    case 'gifencoder':
    case 'gif-encoder-2':
      return code.replace(
        /function LZWEncoder\(width, height, pixels, colorDepth\) \{(?!\n  var remaining)/,
        '$&\n  var remaining, curPixel, n_bits;',
      );
    case 'dbf':
      return code.replace(
        /^(\s*)offset = fieldDescLength \+ 32;/m,
        '$1var offset = fieldDescLength + 32;',
      );
    case 'hamlet':
      return code.replace('var me = arguments.callee;', 'var me = template;');
    case 'parquetjs-lite':
      return code.replace(/^([A-Za-z]\w*) = module\.exports\.\1 = function\(/gm, 'var $&');
    case 'tail-stream':
      return code.replace('module.exports = ts = {', 'module.exports = {');
    case 'jison':
      return code.replaceAll(
        'setMixin[e].name = e;',
        'Object.defineProperty(setMixin[e], "name", {value:e, configurable:true});',
      );
    case 'art-template': {
      const hook =
        "const extension = require('./lib/extension');\n\ntemplate.extension = extension;\nrequire.extensions[template.defaults.extname] = extension;";
      return code.replace(
        hook,
        'template.extension = function () { throw new Error("art-template cannot register module extensions in a Worker"); };',
      );
    }
    case 'enhanced-resolve':
      if (!code.includes('enhanced-resolve: no default file system is available in the browser.'))
        return code;
      return 'module.exports = require("node:fs");\n';
    case 'gpt-3-encoder': {
      const loader =
        "const fs = require('fs')\nconst path = require('path');\n\n" +
        "const encoder = JSON.parse(fs.readFileSync(path.join(__dirname, './encoder.json')));\n" +
        "const bpe_file = fs.readFileSync(path.join(__dirname, './vocab.bpe'), 'utf-8');";
      return code.replace(
        loader,
        () =>
          "const encoder = require('./encoder.json');\nconst bpe_file = " +
          assets.text('vocab.bpe') +
          ';',
      );
    }
    case 'i18n':
      return code.replace("path.join(__dirname, 'locales')", "'/bundle/node_modules/i18n/locales'");
    case 'jimp-compact':
      return code
        .replace('""' + '.concat(__dirname,"/../")', '"/bundle/node_modules/jimp-compact/"')
        .replace(
          '__nccwpck_require__.ab=__dirname+"/"',
          '__nccwpck_require__.ab="/bundle/node_modules/jimp-compact/dist/"',
        );
    case 'jsdom': {
      const worker = 'const syncWorkerFile = require.resolve("./xhr-sync-worker.js");';
      if (!code.includes(worker)) return code;
      return code
        .replace(worker, '')
        .replace(
          'syncWorker = new Worker(syncWorkerFile);',
          'throw new Error("Synchronous XMLHttpRequest requires a separate worker thread");',
        );
    }
    case 'jsonc-parser':
      return code.includes('var v = factory(require, exports);') &&
        code.includes('require("./impl/parser")')
        ? 'module.exports = require("../esm/main.js");\n'
        : code;
    case 'pg-format':
      return code.replace("require(__dirname + '/reserved.js')", "require('./reserved.js')");
    case 'protobufjs':
      return code.replace('require(/* webpackIgnore: true */ "fs")', 'require("node:fs")');
    case 'stylus':
      if (entry === 'lib/renderer.js')
        return code.replace("join(__dirname, 'functions/index.styl')", "'stylus:builtins'");
      return code.replace(
        'this.imports.forEach(function (file) {',
        (match) =>
          'const builtins=' +
          assets.text('lib/functions/index.styl') +
          ';\n' +
          'this.imports.forEach(function (file, index) {\n' +
          '  if (index === 0 && file === "stylus:builtins") {\n' +
          '    const parser = new (require("../parser"))(builtins, {filename:"functions/index.styl"});\n' +
          '    imports.push(...parser.parse().nodes);\n    return;\n  }',
      );
    case 'svg-captcha':
      return code.replace(
        /const fontPath = path\.join\(__dirname, '\.\.\/fonts\/Comismsh\.ttf'\);\s*const font = opentype\.loadSync\(fontPath\);/,
        () => 'const font = opentype.parse(' + assets.bytes('fonts/Comismsh.ttf') + ');',
      );
    case 'text-to-svg': {
      const path = "var DEFAULT_FONT = require('path').join(__dirname, '../fonts/ipag.ttf');";
      if (!code.includes(path) || !code.includes('return new TextToSVG(opentype.loadSync(file));'))
        return code;
      return code
        .replace(path, 'var DEFAULT_FONT = Symbol("default font");')
        .replace(
          'return new TextToSVG(opentype.loadSync(file));',
          () =>
            'return new TextToSVG(file === DEFAULT_FONT ? opentype.parse(' +
            assets.bytes('build/fonts/ipag.ttf', 7 * 1024 * 1024) +
            ') : opentype.loadSync(file));',
        );
    }
    case 'ts-node':
      if (entry === 'dist/index.js')
        return code.replace(
          '    installSourceMapSupport();\n    function installSourceMapSupport() {',
          '    function installSourceMapSupport() {\n        throw new Error("ts-node source map installation requires Node.js module hooks");',
        );
      return code
        .replace(
          "const compiler = projectLocalResolveHelper(name || 'typescript', true);",
          "const compiler = !name || name === 'typescript' ? 'typescript' : projectLocalResolveHelper(name, true);",
        )
        .replace(
          'return (0, util_1.attemptRequireWithV8CompileCache)(require, compiler);',
          'if (compiler === "typescript") return require("typescript");\n    throw new Error("ts-node needs a statically bundled TypeScript compiler");',
        );
    case 'write-file-atomic':
      return code.replace(/(MurmurHash3|\.update)\(__filename\)/, '$1("' + bundled + '")');
    case 'typescript':
      if (version === '7.1.2') {
        const client = entry.includes('/async/') ? 'createClient' : 'new Client';
        const create = 'this.client = ' + client + '(options);';
        return code.includes(create)
          ? 'import { localCompiler as phinbelCompiler } from ' +
              adapterRequest(file, 'compilers/ts7.js') +
              ';\n' +
              code.replace(create, 'this.client = ' + client + '(phinbelCompiler(options));')
          : code;
      }
    // Fall through to the system host in TypeScript 5 and 6.
    case '@ts-morph/common': {
      // Keep the compiler's own sys implementation. Its browser field disables
      // bare built-ins even when the runtime provides nodejs_compat.
      const path =
        'const executingFilePath = __filename.endsWith("sys.js") ? _path.join(_path.dirname(__dirname), "__fake__.js") : __filename;';
      if (!code.includes(path) || !code.includes('const _os = require("os");')) return code;
      if (name === 'typescript') code = declarations(code, assets, bundled);
      return code
        .replace(path, 'const executingFilePath = ' + JSON.stringify(bundled) + ';')
        .replace('swapCase(__filename)', 'swapCase(' + JSON.stringify(bundled) + ')')
        .replace(/require\("(fs|path|os|crypto)"\)/g, 'require("node:$1")');
    }
    default:
      return code;
  }
}
