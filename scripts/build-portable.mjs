import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

import { build } from 'esbuild';

import { rewriteSource } from '../dist/source-rules.js';
import { buildCanvas } from './build-canvas.mjs';
import { buildCompilers } from './build-compilers.mjs';
import { buildMagic } from './build-magic.mjs';
import { buildNapi } from './build-napi.mjs';
import { buildRuntime } from './build-runtime.mjs';
import { buildSass } from './build-sass.mjs';
import { buildSyntax } from './build-syntax.mjs';
import { writeNotices } from './notices.mjs';

const outdir = 'dist/adapters/portable';

function edit(source, before, after) {
  if (!source.includes(before) || source.indexOf(before) !== source.lastIndexOf(before)) {
    throw new Error('Review pinned Worker dependency before updating: ' + before);
  }
  return source.replace(before, () => after);
}

// The two native interfaces take arbitrary bytes, including invalid UTF-8.
// Encode strings at the API boundary and pass through bytes here. Leave salt
// handling, the terminating NUL, password limit and comparison to bcryptjs.
function bcrypt(code, path) {
  const web = rewriteSource('bcryptjs', '3.0.3', 'index.js', path, code);
  return edit(
    web,
    'var passwordb = utf8Array(password),',
    'var passwordb = Array.from(password, c => c.charCodeAt(0)),',
  );
}

// sql.js's asm.js build already instantiates synchronously. Its Emscripten
// shell still schedules a promise for an unused Wasm download. Start SQLite
// inline so a synchronous constructor can use the same engine as initSqlJs.
function sqlite(code) {
  // This private bundle deliberately uses the legacy synchronous build.
  // Do not tell every downstream Worker to switch to runtime Wasm compilation.
  code = edit(
    code,
    `if (typeof console !== "undefined" && typeof console.warn === "function") {
    console.warn(
        "sql.js: the asm.js build is deprecated. "
        + "Use sql-wasm-inline.js (worker.sql-wasm-inline.js for workers) "
        + "for a single JavaScript file with embedded WebAssembly. "
        + "WebAssembly support is required. If you cannot migrate, please "
        + "tell us at https://github.com/sql-js/sql.js/issues/635."
    );
}
`,
    '',
  );
  // better-sqlite3 binds JS numbers as doubles and BigInts as integers.
  // Only its prepared statements set this flag. Ordinary sql.js users keep
  // the original small-integer optimization.
  code = edit(
    code,
    '(e===(e|0)?vc:uc)(this.Xa,h,e)',
    '(!this.phinbelDoubles&&e===(e|0)?vc:uc)(this.Xa,h,e)',
  );
  const host = 'globalThis.process?.versions?.node&&globalThis.process?.type!="renderer"';
  code = edit(code, 'ba=!!globalThis.WorkerGlobalScope,ca=' + host, 'ba=false,ca=false');
  // Da is the pinned asm.js build's synchronous thenable. Verify its
  // implementation and unwrap it here so a cold constructor needs no turn
  // of the event loop. The public initSqlJs() still returns its Promise.
  code = edit(
    code,
    'function Da(a){return{then:function(b){b({instance:new Aa(a)})}}}',
    'function Da(a){return {instance:new Aa(a)}}',
  );
  code = edit(
    code,
    '(async function(){function a(c){c=kd=c.exports;',
    '(function(){function a(c){c=kd=c.exports;',
  );
  code = edit(
    code,
    'return function(c){return a(c.instance)}(await Oa(b))})().then(()=>jd());',
    'a(Da(b).instance);jd()})();',
  );
  // The asm.js loader does not use either of the Node-only branches.
  code = edit(code, 'require("node:fs")', 'undefined');
  code = edit(code, 'require("node:crypto")', 'undefined');
  return code;
}

async function portable(name, entry, transform = (source) => source, nodeBuffer = false) {
  const path = fileURLToPath(import.meta.resolve(entry));
  const { metafile } = await build({
    entryPoints: [path],
    outfile: outdir + '/' + name + '.cjs',
    platform: 'browser',
    ...(nodeBuffer ? { alias: { buffer: 'node:buffer' }, external: ['node:buffer'] } : {}),
    target: 'es2023',
    format: 'cjs',
    bundle: true,
    metafile: true,
    minify: true,
    plugins: [
      {
        name: 'portable-' + name,
        setup(options) {
          options.onLoad({ filter: /\.m?js$/ }, async (a) => {
            if (a.path === path) return { contents: transform(await readFile(path, 'utf8'), path) };
          });
        },
      },
    ],
  });
  return metafile;
}

const password = await portable('bcrypt-bytes', 'bcryptjs', bcrypt);
const database = await portable('sql-asm', 'sql.js/dist/sql-asm.js', sqlite);
// The pinned codec implements raw LZMA2 for XZ but doesn't expose its raw
// block functions publicly. Export those functions from this private bundle.
const xz = new URL('./_chunks/lzma.mjs', import.meta.resolve('@agntn/compressions/lzma'));
const lzma = await portable('lzma', xz.href, (code) =>
  edit(
    code,
    'export { LZMA_CONTAINERS, XZ_CHECKS, lzma };',
    'export { Output } from "./define.mjs"; export { lzma, encoderFor, LzmaEncoder, SEARCH, encodeLzma2, decodeLzma2 };',
  ),
);
// Level uses Buffer.isBuffer for binary keys and values. A second Buffer
// implementation silently turns a Worker's binary keys into UTF-8 strings.
const level = await portable('memory-level', 'memory-level', undefined, true);
const down = await portable('memdown', 'memdown', undefined, true);
const sass = await buildSass(outdir);
const canvas = await buildCanvas(outdir, portable, edit);
await buildNapi(outdir);
await buildRuntime(outdir);
await buildCompilers(outdir);
await buildSyntax(outdir);
await buildMagic(outdir);
await writeNotices(outdir + '/', password, database, lzma, canvas, level, down, sass);

await import('./build-callbacks.mjs');
await import('./build-duckdb.mjs');
await import('./build-ffmpeg.mjs');
