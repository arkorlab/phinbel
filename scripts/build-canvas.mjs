import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';

// CanvasKit 0.43.1 reserves the entire 128 MiB isolate budget on startup.
// Its stack and static data end below 2 MiB. Keep Emscripten's growable
// heap and its maximum, changing only the initial page count in section 5.
// 2048 -> 128 pages (8 MiB) has the same two-byte unsigned LEB128 width.
async function canvasModule() {
  const file = new URL(import.meta.resolve('canvaskit-wasm/bin/canvaskit.wasm'));
  const bytes = await readFile(file);
  const memory = Buffer.from([5, 7, 1, 1, 128, 16, 128, 128, 2]);
  const offset = bytes.indexOf(memory);
  if (
    offset < 0 ||
    offset !== bytes.lastIndexOf(memory) ||
    createHash('sha256').update(bytes).digest('hex') !==
      '9999e3d24828a93230fe65f6c56112300e447302a4f3b2ae4c13fec38da5add5'
  )
    throw new Error('Review CanvasKit memory layout before changing versions');
  bytes.set([128, 1], offset + 4);
  return bytes;
}

// CanvasKit's CPU surface works without WebGL or an HTML document.
// Instantiate the *same* release's precompiled module synchronously, since
// node-canvas and Konva create contexts inside synchronous constructors.
export async function buildCanvas(outdir, portable, edit) {
  await writeFile(outdir + '/canvas.wasm', await canvasModule());
  return portable('canvas', 'canvaskit-wasm', (source) => {
    let code = edit(source, 'return async function(moduleArg={})', 'return function(moduleArg={})');
    code = edit(
      code,
      'aa=!!globalThis.window,fa=!!globalThis.WorkerGlobalScope',
      'aa=false,fa=false',
    );
    code = edit(
      code,
      'ia=globalThis.process?.versions?.node&&globalThis.process?.type!="renderer"',
      'ia=false',
    );
    code = edit(code, 'require("node:fs")', 'undefined');
    code = edit(code, 'ee=await (async function(){var a={a:de};', 'ee=(function(){var a={a:de};');
    code = edit(
      code,
      'a=ee=(await cb(a)).instance.exports',
      'a=ee=new WebAssembly.Instance(Module.wasmModule,a).exports',
    );
    code = edit(
      code,
      'await (async function(){Ha||(ee.ud(),Module.onRuntimeInitialized?.())}());',
      'if (!Ha) { ee.ud(); Module.onRuntimeInitialized?.(); }',
    );
    // These are the concrete implementations used by MakeCanvas. Expose
    // them to the adapter to avoid allocating an extra surface per path.
    code = edit(
      code,
      'a._testing.parseFontString=l;',
      'a._testing.parseFontString=l; a.WorkerPath=R; a.WorkerImageData=K; a.WorkerContext=w;',
    );
    code = edit(
      code,
      'function R(D){this.Wd=new a.PathBuilder;',
      'function R(D){this.Wd=new a.PathBuilder;this.dispose=()=>this.Wd.delete();this.getBuilder=()=>this.Wd;',
    );
    return code;
  });
}
