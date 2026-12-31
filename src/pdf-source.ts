import type { packageAssets } from './package-assets.js';

const root = '/bundle/node_modules/pdfjs-dist/';
type Assets = ReturnType<typeof packageAssets>;

// Keep the PDF.js worker from the selected installation. Its in-process
// handler already handles messages without requiring a worker thread.
export function pdfReader(name: string, code: string, assets: Assets) {
  const module =
    name === 'pdf-parse' ? 'pdfjs-dist/legacy/build/pdf.worker.mjs' : './pdf.worker.mjs';
  const load =
    /const worker = await import\(\s*\/\*webpackIgnore: true\*\/\s*\/\*@vite-ignore\*\/\s*this\.workerSrc\s*\);/;
  const globals =
    /if \(isNodeJS\) \{\n  let canvas;\n  try \{\n    const require2? = process\.getBuiltinModule\("module"\)\.createRequire\(import\.meta\.url\);[\s\S]*?\n\}\n(?=async function node_utils_fetchData)/;
  if (!load.test(code) || !globals.test(code)) return code;
  // Avoid installing DOM shims on globalThis for unrelated applications.
  code = code
    .replace(globals, () => 'const {DOMMatrix,ImageData,Path2D} = phinbelCanvas;\n')
    .replace(
      /const require2? = process\.getBuiltinModule\("module"\)\.createRequire\(import\.meta\.url\);\n    const canvas = require2?\("@napi-rs\/canvas"\);/,
      'const canvas = phinbelCanvas;',
    )
    .replace(
      load,
      () =>
        'const worker = this.workerSrc==="./pdf.worker.mjs" ? await import(' +
        JSON.stringify(module) +
        ') : await import(this.workerSrc);',
    )
    .replace(
      'getFactoryUrlProp(src.wasmUrl);',
      'getFactoryUrlProp(src.wasmUrl) ?? "' + root + 'wasm/";',
    );
  if (name === 'pdfjs-dist') {
    // The Node factories expect a directory next to the package. Include only
    // published CMaps and font data, and inflate an asset only when requested.
    const resources = [
      ...assets.files('standard_fonts', /\.(?:ttf|pfb)$/),
      ...assets.files('cmaps', /\.bcmap$/),
    ];
    const cases = resources
      .map(
        (path) =>
          'case ' +
          JSON.stringify(root + path) +
          ':return new Uint8Array(' +
          assets.bytes(path) +
          ');',
      )
      .join('\n');
    code = code
      .replace(
        'async function node_utils_fetchData(url) {',
        () => 'async function node_utils_fetchData(url) {\n switch(url){\n' + cases + '\n}\n',
      )
      .replace(
        'getFactoryUrlProp(src.cMapUrl);',
        'getFactoryUrlProp(src.cMapUrl) ?? "' + root + 'cmaps/";',
      )
      .replace(
        'getFactoryUrlProp(src.standardFontDataUrl);',
        'getFactoryUrlProp(src.standardFontDataUrl) ?? "' + root + 'standard_fonts/";',
      );
  }
  return 'import phinbelCanvas from "@napi-rs/canvas";\n' + code;
}

// The existing Emscripten glue supplies the imports and initializes the
// exports. Only the default bundled decoder URL selects our compiled module.
export function pdfWorker(code: string) {
  if (
    code.includes('import phinbelJpx') ||
    !code.includes('WebAssembly.instantiate(this.#buffer, imports)')
  )
    return code;
  const old = !code.includes('class WasmImage {');
  const dir = JSON.stringify(root + 'wasm/');
  const boot =
    'new WebAssembly.Instance(' +
    (old ? 'phinbelJpx' : 'phinbelDecoders[this._filename]') +
    ',imports)';
  let header =
    'import phinbelJpx from "../../wasm/openjpeg.wasm";\n' +
    'import phinbelColor from "../../wasm/qcms_bg.wasm";\n' +
    'import {DOMMatrix} from "@napi-rs/canvas";\n';
  if (!old)
    header +=
      'import phinbelJbig from "../../wasm/jbig2.wasm";\n' +
      'const phinbelDecoders={"openjpeg.wasm":phinbelJpx,"jbig2.wasm":phinbelJbig};\n';
  const color = /fetchSync\(\x60\$\{this\.#wasmUrl\}qcms_bg\.wasm\x60\)/;
  code = code.replace(color, (match) => 'this.#wasmUrl===' + dir + ' ? phinbelColor : ' + match);
  if (code.includes('async #getWasmInstance(imports) {')) {
    return (
      header +
      code.replace(
        'async #getWasmInstance(imports) {',
        '$&\n if (WasmImage.#wasmUrl===' + dir + ') return ' + boot + ';',
      )
    );
  }
  return (
    header +
    code.replace(
      'async #instantiateWasm(fallbackCallback, imports, successCallback) {',
      '$&\n if (' +
        (old ? 'this' : 'WasmImage') +
        '.#wasmUrl===' +
        dir +
        ') return successCallback(' +
        boot +
        ');',
    )
  );
}

export function pdfFiles(name: string, code: string) {
  if (name === 'pdf-to-img')
    return code.replace(
      'createRequire(import.meta.url).resolve("pdfjs-dist/package.json")',
      JSON.stringify(root + 'package.json'),
    );
  if (!code.includes("require.resolve('pdfjs-dist/package.json')")) return code;
  return code
    .replace("require.resolve('pdfjs-dist/package.json')", JSON.stringify(root + 'package.json'))
    .replace(
      'const missing = const_js_1.PDFJS_WASM_DECODER_FILES.filter',
      'const missing = directory === "' +
        root +
        'wasm" ? [] : const_js_1.PDFJS_WASM_DECODER_FILES.filter',
    );
}
