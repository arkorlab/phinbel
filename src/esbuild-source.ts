import { adapterRequest, packageAssets } from './package-assets.js';

export function esbuildWasm(
  entry: string,
  file: string,
  code: string,
  track?: (file: string) => void,
) {
  const banner = 'var version = "0.28.2";';
  if (
    !code.includes(banner) ||
    !code.includes('function createChannel(streamIn)') ||
    code.includes('import phinbelWasm from ')
  )
    return code;
  const assets = packageAssets(file, entry, track);
  const browser = entry === 'lib/main.js' ? assets.read('lib/browser.js').toString('utf8') : code;
  const start = browser.indexOf(banner);
  const end = browser.indexOf('var browser_default = browser_exports;');
  if (start < 0 || end <= start) return code;

  // Keep the flag validation, message protocol, error types and exports
  // from the installed release. Give the Go glue its own global object.
  const glue = assets.read('wasm_exec.js').toString('utf8');
  if (!glue.includes('globalThis.Go = class')) return code;
  return (
    'import phinbelWasm from "../esbuild.wasm";\n' +
    'import {binding as phinbelBinding} from ' +
    adapterRequest(file, 'compilers/esbuild-service.js') +
    ';\n' +
    browser.slice(0, start) +
    banner +
    'const {analyzeMetafile,analyzeMetafileSync,build,buildSync,context,formatMessages,formatMessagesSync,initialize,stop,transform,transformSync}=' +
    'phinbelBinding(phinbelWasm,createChannel,browser_exports,function(globalThis){const fs=globalThis.fs;\n' +
    glue +
    '\n});\n' +
    browser.slice(end)
  );
}
