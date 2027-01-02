import { asset, oniguruma, viz } from './embedded-wasm.js';
import { adapterRequest, packageAssets } from './package-assets.js';
import { postgresSource } from './pglite-source.js';

// Workers link Wasm assets as compiled WebAssembly.Module objects, not
// bytes or instantiated exports. Keep the imports, glue, memory, and ABI
// of the exact published version together. Never compile a buffer at runtime.
type Row = [string, string | string[], string | string[], boolean?];
const files: Row[] = [
  ['tesseract.js-core', '7.0.0', 'tesseract-core.js'],
  ['@duckdb/duckdb-wasm', '1.33.1-dev57.0', 'dist/duckdb-node-blocking.cjs', true],
  ['@electric-sql/pglite', '0.6.4', ['dist/chunk-CN4FP43F.js', 'dist/chunk-7UUTIDJI.js'], true],
  ['onnxruntime-web', '1.31.1', ['dist/ort.bundle.min.mjs', 'dist/ort.wasm.bundle.min.mjs']],
  ['@tensorflow/tfjs-backend-wasm', '4.22.0', 'wasm-out/tfjs-backend-wasm.js'],
  ['7z-wasm', '1.2.0', '7zz.es6.js'],
  ['@ffmpeg/core', '0.12.10', 'dist/esm/ffmpeg-core.js'],
  ['zstd-codec', '0.1.5', ['lib/module.js', 'lib/zstd-codec-binding-wasm.js'], true],
  ['xmllint-wasm', '5.3.0', ['index-browser.mjs', 'index-node.js', 'xmllint-browser.mjs']],
  ['lightningcss-wasm', '1.33.0', ['index.mjs', 'wasm-node.mjs']],
  ['@rollup/wasm-node', ['4.71.1', '5.2.1'], 'dist/wasm-node/bindings_wasm.js', true],
  ['@resvg/resvg-wasm', '2.6.2', 'index.mjs'],
  ['yoga-layout', '3.2.1', 'dist/binaries/yoga-wasm-base64-esm.js'],
  ['@css-inline/css-inline-wasm', '1.0.3', 'index.mjs'],
  ['wa-sqlite', '1.0.0', 'dist/wa-sqlite.mjs'],
  ['vscode-oniguruma', '2.0.1', 'release/main.js'],
  ['web-tree-sitter', '0.27.3', 'web-tree-sitter.js'],
  ['@shikijs/engine-oniguruma', '4.8.3', 'dist/wasm-inlined.mjs'],
  ['@viz-js/viz', '3.32.0', ['dist/viz.js', 'dist/viz.cjs']],
  ['@sqlite.org/sqlite-wasm', '3.55.0-build1', 'dist/sqlite3-bundler-friendly-CKJF5XEn.mjs'],
  ['@hyzyla/pdfium', '3.0.1', 'dist/index.esm.browser.js'],
  ['libpg-query', '18.3.0', 'wasm/index.js'],
  ['geos-wasm', '4.2.0', 'build/package/geos.esm.js'],
  ['tiktoken', '1.0.22', ['tiktoken.js', 'lite/tiktoken.js']],
  ['@dqbd/tiktoken', '1.0.22', ['tiktoken.js', 'lite/tiktoken.js']],
  ['brotli-wasm', '3.0.1', ['pkg.bundler/brotli_wasm_bg.js', 'index.web.js']],
  ['@swc/wasm', '1.16.32', 'wasm.js', true],
  ['@biomejs/wasm-nodejs', ['2.5.2', '2.6.12'], 'biome_wasm.js', true],
  ['@parcel/source-map', '2.1.1', 'dist/wasm-bindings-web.js', true],
  ['parquet-wasm', '0.9.0', 'esm/parquet_wasm.js'],
  ['source-map', '0.8.0', ['lib/read-wasm-browser.js', 'lib/wasm.js']],
  [
    '@bokuweb/zstd-wasm',
    '0.0.28',
    [
      'dist/web/index.web.js',
      'dist/web/zstd.js',
      'dist/common/index.node.js',
      'dist/common/zstd.js',
    ],
  ],
  ['node-unrar-js', '2.0.2', 'esm/js/unrar.singleton.js'],
  ['re2-wasm', '1.0.2', 'build/wasm/re2.js', true],
];
export const wasmRules = files.map(([name, versions, entries, needsNode = false]) => ({
  name,
  versions: typeof versions === 'string' ? [versions] : versions,
  entries: typeof entries === 'string' ? [entries] : entries,
  needsNode,
  reason: 'Link the package’s compiled Wasm module as a Worker asset.',
}));

function link(code: string, path: string, match: string | RegExp, value: string) {
  const result = code.replace(match, () => value);
  if (result === code || code.includes('import phinbelWasm from ')) return code;
  return 'import phinbelWasm from ' + JSON.stringify(path) + ';\n' + result;
}

function nodeGlue(code: string, path: string) {
  return link(
    code,
    path,
    /const (?:path|wasmPath) = [^\n]+\.wasm['\x60]\)?;\nconst (?:bytes|wasmBytes) = require\('fs'\)\.readFileSync\((?:path|wasmPath)\);\n+const wasmModule = new WebAssembly\.Module\((?:bytes|wasmBytes)\);/,
    'const wasmModule = phinbelWasm;',
  );
}

// Emscripten exposes a hook for supplying a compiled module. The callback
// must run synchronously for APIs such as RE2 that are used immediately.
const instantiate =
  'instantiateWasm(imports,ready) { const instance = new WebAssembly.Instance(phinbelWasm,imports); ready(instance,phinbelWasm); return instance.exports; }';

function callbacks(file: string, code: string) {
  return (
    'import phinbelCallbacks from ' +
    adapterRequest(file, 'portable/callbacks.wasm') +
    ';\n' +
    'function phinbelCallback(f, signature, ptr="i"){' +
    'const key=signature.replace(/[psP]/g,ptr);' +
    'const fn=new WebAssembly.Instance(phinbelCallbacks,{e:{f}}).exports[key];' +
    'if(typeof fn!=="function") throw new TypeError("Unsupported Wasm callback signature: "+signature);' +
    'return fn;}\n' +
    code
  );
}

function acceptBinary(file: string, code: string) {
  return (
    'import {compiled as phinbelCompiled} from ' +
    adapterRequest(file, 'wasm-binary.js') +
    ';\n' +
    code
  );
}

export function wasmSource(
  name: string,
  entry: string,
  file: string,
  code: string,
  track?: (file: string) => void,
) {
  switch (name) {
    case 'tesseract.js-core': {
      const tail = code.indexOf(
        'if(typeof exports==="object"&&typeof module==="object"){module.exports=TesseractCore;',
      );
      if (tail < 0) return code;
      return link(
        code.slice(0, tail) + 'export default TesseractCore;',
        './tesseract-core.wasm',
        'var e=moduleArg,aa="object"==typeof window,ba="undefined"!=typeof WorkerGlobalScope,ca="object"==typeof process&&process.versions?.node&&"renderer"!=process.type,',
        'var e={' + instantiate + ',...moduleArg},aa=false,ba=false,ca=false,',
      );
    }
    case '@duckdb/duckdb-wasm': {
      const start = code.indexOf('instantiateWasm(e,r){globalThis.DUCKDB_RUNTIME={};');
      const end = code.indexOf('instantiateImpl(e){', start);
      const exports = /0&&\(module.exports=\{([\w,]+)\}\);/.exec(code);
      if (start < 0 || end < 0 || !exports) return code;
      // Keep DuckDB's blocking Node VFS and Arrow integration. Give each
      // database its own file caches instead of using a global runtime.
      const patched = (
        code.slice(0, start) +
        'instantiateWasm(e,r){const m=new WebAssembly.Instance(phinbelWasm,e);r(m,phinbelWasm);return m.exports;}' +
        code.slice(end)
      )
        .replace('var Z={_files:new Map', 'function phinbelRuntime(){const Z={_files:new Map')
        .replace('};var rl=He(Yn());', '};return Z}var Z=phinbelRuntime();var rl=He(Yn());')
        .replaceAll(
          'ENVIRONMENT_IS_WORKER=typeof WorkerGlobalScope<"u"',
          'ENVIRONMENT_IS_WORKER=false',
        )
        .replace(
          /convertJsFunctionToWasm=\(e,r\)=>\{if\(typeof WebAssembly\.Function.{1,430}return _\},wasmTable=/g,
          'convertJsFunctionToWasm=phinbelCallback,wasmTable=',
        )
        .replaceAll('globalThis.DUCKDB_RUNTIME', 'Module.phinbelRuntime')
        .replaceAll(
          '...e,instantiateWasm:this.instantiateWasm.bind(this)',
          '...e,phinbelRuntime:this._runtime,instantiateWasm:this.instantiateWasm.bind(this)',
        )
        .replaceAll(
          'ENVIRONMENT_IS_NODE=typeof process=="object"&&typeof process.versions=="object"&&typeof process.versions.node=="string"&&process.type!="renderer"',
          'ENVIRONMENT_IS_NODE=false',
        )
        .replace(
          /require\("(os|path|fs|crypto|stream|events|zlib|url|net|tls|http|https|util)"\)/g,
          'require("node:$1")',
        )
        .replace('module.exports=cl(Hp);', 'const phinbelDuck=cl(Hp);export default phinbelDuck;')
        .replace(exports[0], 'export const {' + exports[1] + '}=phinbelDuck;');
      return link(
        callbacks(file, patched),
        './duckdb-eh.wasm',
        'return(await Br()).wasmExceptions&&p.eh?new Et(e,r,p.eh.mainModule):new bt(e,r,p.mvp.mainModule)',
        'return new Et(e,r===Z?phinbelRuntime():r,p.eh?.mainModule??"duckdb-eh.wasm")',
      );
    }
    case '@electric-sql/pglite': {
      const env =
        'ENVIRONMENT_IS_NODE=globalThis.process?.versions?.node&&globalThis.process?.type!="renderer";';
      if (!code.includes(env)) return code;
      code = code.replace(env, 'ENVIRONMENT_IS_NODE=false;');
      code = callbacks(
        file,
        code.replace(
          /convertJsFunctionToWasm=\(e,\w\)=>\{var [^;]+;return \w\},addFunction=/,
          'convertJsFunctionToWasm=phinbelCallback,addFunction=',
        ),
      );
      return postgresSource(entry, file, code, track);
    }
    case 'onnxruntime-web': {
      if (!code.includes('ONNX Runtime Web v1.31.1')) return code;
      // ORT Web's default bundle also contains WebGPU and dynamic worker
      // imports. The wasm bundle exposes the same CPU session API.
      if (entry === 'dist/ort.bundle.min.mjs')
        return 'export * from "./ort.wasm.bundle.min.mjs";export {default} from "./ort.wasm.bundle.min.mjs";';
      const loader = '[g,y]=await po(c,d,a>1,!!h||!!m)';
      const config = 'let v={numThreads:a};';
      if (!code.includes(loader) || !code.includes(config)) return code;
      return link(
        code.replace(loader, '[g,y]=[undefined,io]'),
        './ort-wasm-simd-threaded.wasm',
        config,
        'if(o||h)throw new Error("ORT requires the linked Worker module");r.numThreads=1;let v={numThreads:1,' +
          instantiate +
          '};',
      );
    }
    case '@tensorflow/tfjs-backend-wasm': {
      const start = 'WasmBackendModule = WasmBackendModule || {};';
      const tail = code.indexOf("if (typeof exports === 'object' && typeof module === 'object')");
      if (tail < 0 || !code.includes(start)) return code;
      // The same JS factory supports the baseline and SIMD builds. Link the
      // baseline binary directly, with no threads or Node process listeners.
      return link(
        code.slice(0, tail) + 'export default WasmBackendModule;\n',
        './tfjs-backend-wasm.wasm',
        start,
        'const process = undefined; WasmBackendModule = WasmBackendModule || {}; if (!WasmBackendModule.instantiateWasm) WasmBackendModule.instantiateWasm=({' +
          instantiate +
          '}).instantiateWasm;',
      );
    }
    case '7z-wasm':
      return link(
        code,
        './7zz.wasm',
        /var Module=moduleArg;var ENVIRONMENT_IS_WEB=typeof window=="object";var ENVIRONMENT_IS_WORKER=typeof WorkerGlobalScope!="undefined";var ENVIRONMENT_IS_NODE=[^;]+;/,
        'var Module=moduleArg;if(!Module.instantiateWasm&&!Module.wasmBinary)Module.instantiateWasm=({' +
          instantiate +
          '}).instantiateWasm;var ENVIRONMENT_IS_WEB=false,ENVIRONMENT_IS_WORKER=false,ENVIRONMENT_IS_NODE=false;',
      );
    case '@ffmpeg/core': {
      const init = 'var Module=typeof createFFmpegCore!="undefined"?createFFmpegCore:{};';
      if (
        code.includes('import phinbelWasm from ') ||
        !code.includes(init) ||
        !code.includes('Module["_ffprobe"](args.length,stringsToPtr(args))')
      )
        return code;
      // This release's JS wrapper discards ffprobe's C return value.
      return link(
        code,
        './ffmpeg-core.wasm',
        init,
        init +
          'if(!Module.instantiateWasm&&!Module.wasmBinary)Module.instantiateWasm=({' +
          instantiate +
          '}).instantiateWasm;',
      )
        .replace('scriptDirectory=self.location.href', 'scriptDirectory=""')
        .replace(
          'Module["_ffprobe"](args.length,stringsToPtr(args))',
          'Module["ret"]=Module["_ffprobe"](args.length,stringsToPtr(args))',
        );
    }
    case 'xmllint-wasm':
      return xmlLint(entry, code);
    case 'zstd-codec': {
      if (entry === 'lib/module.js')
        return code.includes("require('./zstd-codec-binding-wasm.js')(Module)")
          ? 'exports.run = f => {const mod = { onRuntimeInitialized(){f(mod)} }; require("./zstd-codec-binding-wasm.js").default(mod);};'
          : code;
      const binary =
        /var wasmBinaryFile="data:application\/octet-stream;base64,(AGFzbQ[\w+/=]+)";/.exec(code);
      const start = "if (typeof exports === 'object' && typeof module === 'object')";
      const offset = code.indexOf(start);
      if (!binary || offset < 0 || !code.includes('Module = Module || {};')) return code;
      return (
        asset(Buffer.from(binary[1], 'base64')) +
        code
          .slice(0, offset)
          .replace(binary[0], 'var wasmBinaryFile="zstd.wasm";')
          .replace(
            'Module = Module || {};',
            'Module = Object.assign(Module || {}, {' + instantiate + '});',
          )
          .replace('ENVIRONMENT_HAS_NODE=typeof process==="object"', 'ENVIRONMENT_HAS_NODE=false') +
        '\nexport default Module;'
      );
    }
    case 'lightningcss-wasm': {
      if (entry === 'wasm-node.mjs')
        return link(
          code,
          './lightningcss_node.wasm',
          /let wasmBytes = fs\.readFileSync\(new URL\('lightningcss_node.wasm', import\.meta\.url\)\);\nlet wasmModule = new WebAssembly\.Module\(wasmBytes\);/,
          'let wasmModule=phinbelWasm;',
        );
      const start = 'export default async function init(input) {';
      const sync =
        'function prepare(){ if(wasm)return; let env; const instance=new WebAssembly.Instance(phinbelWasm,{env:{' +
        '...napi,await_promise_sync,__getrandom_v03_custom(ptr,len){crypto.getRandomValues(env.memory.subarray(ptr,ptr+len))}}});' +
        'instance.exports.register_module(); env=new Environment(instance); bundleAsyncInternal=createBundleAsync(env); wasm=env.exports; }\n';
      const hooked = link(
        code,
        './lightningcss_node.wasm',
        start,
        sync + start + '\n if(input===undefined)return prepare();',
      );
      if (hooked === code) return code;
      return hooked.replace(
        /export function (?:transform|transformStyleAttribute|bundle|bundleAsync)\(options\) \{/g,
        '$&\n prepare();',
      );
    }
    case '@rollup/wasm-node':
      return nodeGlue(code, './bindings_wasm_bg.wasm');
    case '@resvg/resvg-wasm':
      return link(
        code,
        './index_bg.wasm',
        'if (!initialized)\n      throw new Error("Wasm has not been initialized. Call `initWasm()` function.");',
        'if (!initialized) { const imports=__wbg_get_imports(); __wbg_init_memory(imports); ' +
          '__wbg_finalize_init(new WebAssembly.Instance(phinbelWasm,imports),phinbelWasm); initialized=true; }',
      );
    case 'yoga-layout': {
      const match = /H="data:application\/octet-stream;base64,(AGFzbQ[\w+/=]+)";/.exec(code);
      if (!match || !code.includes('if(h.instantiateWasm)try{return h.instantiateWasm(d,'))
        return code;
      return (
        asset(Buffer.from(match[1], 'base64')) +
        code.replace(
          match[0],
          'H="data:application/octet-stream;base64,";if(!h.instantiateWasm&&!h.wasmBinary)h.instantiateWasm=({' +
            instantiate +
            '}).instantiateWasm;',
        )
      );
    }
    case '@css-inline/css-inline-wasm': {
      const result = link(
        code,
        './index_bg.wasm',
        'await __wbg_init({ module_or_path: await module_or_path });',
        'const input=await module_or_path; await __wbg_init({ module_or_path:phinbelCompiled(input) ?? input ?? phinbelWasm });',
      );
      return result === code
        ? code
        : acceptBinary(file, result) +
            '\nexport function phinbelInit(){ if(initialized)return; const imports=__wbg_get_imports(); ' +
            '__wbg_finalize_init(new WebAssembly.Instance(phinbelWasm,imports),phinbelWasm); initialized=true; }\n';
    }
    case 'vscode-oniguruma': {
      const before = 'function(e){return t=>WebAssembly.instantiate(e,t)}(r)';
      if (!code.includes(before)) return code;
      return acceptBinary(
        file,
        code.replace(
          before,
          'function(e){const m=phinbelCompiled(e);return m?async t=>({instance:new WebAssembly.Instance(m,t),module:m}):t=>WebAssembly.instantiate(e,t)}(r)',
        ),
      );
    }
    case 'wa-sqlite': {
      const result = link(
        code,
        './wa-sqlite.wasm',
        'var f=moduleArg,aa,ba;',
        'var f=moduleArg,aa,ba; const binary=f.wasmBinary?phinbelCompiled(f.wasmBinary):f.locateFile?undefined:phinbelWasm; ' +
          'if(binary && !f.instantiateWasm)f.instantiateWasm=({ ' +
          instantiate.replaceAll('phinbelWasm', 'binary') +
          ' }).instantiateWasm;',
      );
      if (result === code) return code;
      // The Emscripten glue eagerly computes a URL even when instantiateWasm
      // already has the module. Keep an explicit locateFile callback intact.
      return acceptBinary(
        file,
        result.replace(
          'else C=(new URL("wa-sqlite.wasm",import.meta.url)).href;',
          'else if(!f.instantiateWasm)C=(new URL("wa-sqlite.wasm",import.meta.url)).href;',
        ),
      );
    }
    case 'web-tree-sitter': {
      const original =
        'var ENVIRONMENT_IS_NODE = typeof process == "object" && process.versions?.node && process.type != "renderer";';
      if (!code.includes(original)) return code;
      const result = link(
        code,
        './web-tree-sitter.wasm',
        'wasmBinaryFile ??= findWasmBinary();',
        'if(!wasmBinary && !Module.locateFile)return receiveInstance(new WebAssembly.Instance(phinbelWasm,info2),phinbelWasm);\n    wasmBinaryFile ??= findWasmBinary();',
      );
      if (result === code) return code;
      const js = result
        .replace(original, 'var ENVIRONMENT_IS_NODE = false;')
        .replace(
          'await C.loadWebAssemblyModule(binary2,',
          'await C.loadWebAssemblyModule(phinbelCompiled(binary2) ?? binary2,',
        )
        .replace(
          /var bytes = Uint8Array\.of\(\s+0,\s+97,\s+115,\s+109,[\s\S]+?var wrappedFunc = instance2\.exports\["f"\];/,
          'var wrappedFunc = phinbelCallback(func2,sig);',
        );
      return acceptBinary(file, callbacks(file, js));
    }
    case '@shikijs/engine-oniguruma':
      return oniguruma(code);
    case '@viz-js/viz':
      return viz(code);
    case 'libpg-query':
      return link(
        code,
        './libpg-query.wasm',
        'let compiledWasm;',
        'let compiledWasm = phinbelWasm;',
      );
    case '@sqlite.org/sqlite-wasm': {
      const start = code.indexOf('const wasmCode = [1, 96];');
      const finish =
        'return new WebAssembly.Instance(new WebAssembly.Module(new Uint8Array(wasmCode)), { e: { f: func } }).exports["f"];';
      const end = code.indexOf(finish, start);
      if (start < 0 || end < 0) return code;
      const linked = link(
        code,
        './sqlite3.wasm',
        'var instantiateWasm = Module["instantiateWasm"];',
        'var instantiateWasm = Module["instantiateWasm"] ?? (Module.wasmBinary || Module.locateFile ? undefined : ({ ' +
          instantiate +
          ' }).instantiateWasm);',
      );
      if (linked === code) return code;
      return callbacks(
        file,
        linked
          .replace(
            code.slice(start, end + finish.length),
            'return phinbelCallback(func, sig[0]+sigParams, __ptrIR==="i64"?"j":"i");',
          )
          .replaceAll(
            'if (!sqlite3.opfs || sqlite3.config.disable?.vfs?',
            'if (!globalThis.navigator?.storage?.getDirectory || !sqlite3.opfs || sqlite3.config.disable?.vfs?',
          ),
      );
    }
    case '@hyzyla/pdfium':
      return link(
        code,
        './pdfium.wasm',
        /else if \(instantiateWasm\) loadOptions\.instantiateWasm = instantiateWasm;\s+else if \(typeof window !== "undefined"\) \{\s+console.error\(NO_OPTION_WARNING\);\s+throw new Error\(NO_OPTION_WARNING\);\s+\}/,
        'else loadOptions.instantiateWasm = instantiateWasm ?? ({ ' +
          instantiate +
          ' }).instantiateWasm;',
      );
    case 'geos-wasm': {
      const initial = 'const n=t.Module,{wasmUrl:x,wasmBinary:e,wasmModule:E}=j';
      const start = code.indexOf('i??=function(A){for(var v,b=0,r=A.length');
      const end = code.indexOf(',A((await S(v)).instance)', start);
      if (start < 0 || end < 0 || !code.includes(initial)) return code;
      // Drop the inline copy of geos.wasm. Both ABIs have a matching
      // binary next to the bundled JS.
      // Both generated loaders try createRequire(import.meta.url) when
      // nodejs_compat is enabled. A prelinked module needs no Node loader.
      const source = (code.slice(0, start) + 'i??=null' + code.slice(end)).replaceAll(
        'f=globalThis.process?.versions?.node&&"renderer"!=globalThis.process?.type',
        'f=!b.instantiateWasm&&globalThis.process?.versions?.node&&"renderer"!=globalThis.process?.type',
      );
      const linked = link(
        source,
        './geos.wasm',
        initial,
        initial.replace(
          'wasmModule:E',
          'wasmModule:E=!x&&!e?(r?phinbelWasm64:phinbelWasm):undefined',
        ),
      );
      const wrap =
        /v=Uint8Array\.of\(0,97,115,109,1,0,0,0,1,[^;\n]+?v=new WebAssembly\.Instance\(v,\{e:\{f:A\}\}\).exports.f/g;
      if (linked.match(wrap)?.length !== 2) return code;
      let abi = 0;
      return callbacks(
        file,
        'import phinbelWasm64 from "./geos64.wasm";\n' +
          linked.replace(wrap, () =>
            abi++ ? 'v=phinbelCallback(A,v,"j")' : 'v=phinbelCallback(A,v)',
          ),
      );
    }
    case 'tiktoken':
    case '@dqbd/tiktoken':
    case 'brotli-wasm': {
      if (entry === 'index.web.js')
        return link(
          code,
          './pkg.web/brotli_wasm_bg.wasm',
          'export default init().then(() => brotliWasm);',
          'export default init(phinbelWasm).then(() => brotliWasm);',
        );
      const base = name === 'brotli-wasm' ? './brotli_wasm_bg' : './tiktoken_bg';
      const glue = JSON.stringify(base + '.js');
      return link(
        code,
        base + '.wasm',
        /import \* as wasm from ["']\.\/(?:brotli_wasm|tiktoken)_bg\.wasm["'];/,
        'import * as glue from ' +
          glue +
          ';\nconst wasm = new WebAssembly.Instance(phinbelWasm,{' +
          glue +
          ':glue}).exports;',
      );
    }
    case '@swc/wasm':
      return nodeGlue(code, './wasm_bg.wasm');
    case '@biomejs/wasm-nodejs':
      return nodeGlue(code, './biome_wasm_bg.wasm');
    case '@parcel/source-map': {
      // This web entry asynchronously initializes the binding during
      // module evaluation. Reuse the synchronous glue shipped alongside it.
      const base = 'parcel_sourcemap_wasm/dist-node/parcel_sourcemap_wasm';
      if (!code.includes('require("../parcel_sourcemap_wasm/dist-web/parcel_sourcemap_wasm.js")'))
        return code;
      const source = packageAssets(file, entry, track)
        .read(base + '.js')
        .toString();
      const result = nodeGlue(source, '../' + base + '_bg.wasm');
      return result === source ? code : result;
    }
    case 'parquet-wasm':
      return link(
        code,
        './parquet_wasm_bg.wasm',
        'export { initSync, __wbg_init as default };',
        'initSync({ module: phinbelWasm });\nexport { initSync, __wbg_init as default };',
      );
    case 'source-map':
      if (entry.endsWith('read-wasm-browser.js')) {
        return link(
          code,
          './mappings.wasm',
          'let mappingsWasm = null;',
          'let mappingsWasm = phinbelWasm;',
        ).replace(
          'if (mappingsWasm instanceof ArrayBuffer)',
          'if (mappingsWasm instanceof WebAssembly.Module || mappingsWasm instanceof ArrayBuffer)',
        );
      }
      return code.replace(
        'exports: Wasm.instance.exports,',
        'exports: (Wasm.instance ?? Wasm).exports,',
      );
    case '@bokuweb/zstd-wasm':
      if (entry === 'dist/common/index.node.js')
        return link(
          code,
          './zstd.wasm',
          /const \{ readFile \} = require\('fs\/promises'\);[^;]+;\s+return readFile\(resolve\(__dirname, '\.\/zstd\.wasm'\)\);/,
          'return phinbelWasm;',
        );
      if (entry.endsWith('index.web.js')) {
        return link(
          code,
          './zstd.wasm',
          '// @ts-ignore\n    const url = new URL(',
          'if (path == null) return phinbelWasm;\n    const url = new URL(',
        );
      }
      return code
        .replace('self.location.href;', 'self.location?.href;')
        .replace(
          'var result = yield instantiateAsync(wasmBinary, wasmBinaryFile, info);',
          'var result = wasmBinary instanceof WebAssembly.Module ? { module:wasmBinary, instance:new WebAssembly.Instance(wasmBinary,info) } : yield instantiateAsync(wasmBinary, wasmBinaryFile, info);',
        );
    case 'node-unrar-js':
      return link(
        code,
        './unrar.wasm',
        'await unrarFactory(options);',
        'await unrarFactory(options ?? { ' + instantiate + ' });',
      );
    case 're2-wasm': {
      const initial = "var Module = typeof Module !== 'undefined' ? Module : {};";
      if (!code.includes(initial)) return code;
      return link(code, './re2.wasm', initial, 'var Module = { ' + instantiate + ' };')
        // Emscripten's missing-dependency diagnostic starts a timer even
        // when the only dependency is provided synchronously by this hook.
        .replace(
          "runDependencyWatcher === null && typeof setInterval !== 'undefined'",
          "!Module.instantiateWasm && runDependencyWatcher === null && typeof setInterval !== 'undefined'",
        )
        .replace("scriptDirectory = __dirname + '/';", "scriptDirectory = './';");
    }
    default:
      return code;
  }
}

// Reuse xmllint's validation, limits, MEMFS and error reporting. Only the
// channel between the caller and its dedicated worker is replaced. Each
// invocation has its own stdout, stderr, heap and Emscripten instance.
function xmlLint(entry: string, code: string) {
  if (entry === 'index-node.js')
    return code.includes("new Worker(require('path').resolve(__dirname, './xmllint-node.js'))")
      ? 'module.exports = require("./index-browser.mjs");'
      : code;
  if (entry === 'index-browser.mjs') {
    const start = code.indexOf("worker = new Worker(new URL('./xmllint-browser.mjs'");
    const end = code.indexOf('worker.postMessage(preprocessedOptions);', start);
    if (start < 0 || end < 0) return code;
    return (
      'import {validate as runValidation} from "./xmllint-browser.mjs";\n' +
      code.slice(0, start) +
      'runValidation(preprocessedOptions, data => onmessage({data})).catch(onerror);' +
      code.slice(end + 'worker.postMessage(preprocessedOptions);'.length)
    );
  }
  const start = code.indexOf("if (typeof exports === 'object' && typeof module === 'object')");
  const body = code.indexOf(';(function initWorker() {', start);
  const end = code.indexOf("addEventListener('message', onWorkerMessage);", body);
  if (start < 0 || body < 0 || end < 0 || !code.includes('h.instantiateWasm')) return code;
  const implementation = code
    .slice(body + ';(function initWorker() {'.length, end)
    .replace('Module({', 'return Module({' + instantiate + ',')
    .replace(
      /,\s*locateFile\(path\) \{[\s\S]*?return new URL\('\.\/xmllint\.wasm', import\.meta\.url\)\.href;\s*\}/,
      '',
    );
  return (
    'import phinbelWasm from "./xmllint.wasm";\n' +
    code.slice(0, start) +
    'export async function validate(data,postMessage){' +
    implementation +
    '\nreturn onWorkerMessage({data});}\n'
  );
}
