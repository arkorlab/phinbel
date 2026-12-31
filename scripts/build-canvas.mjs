import { copyFile } from 'node:fs/promises';

// CanvasKit's CPU surface works without WebGL or an HTML document.
// Instantiate the *same* release's precompiled module synchronously, since
// node-canvas and Konva create contexts inside synchronous constructors.
export async function buildCanvas(outdir, portable, edit) {
  await copyFile(
    new URL(import.meta.resolve('canvaskit-wasm/bin/canvaskit.wasm')),
    outdir + '/canvas.wasm',
  );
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
