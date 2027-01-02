import { createRequire } from 'node:module';

import { adapterRequest, packageAssets } from './package-assets.js';

export function ocrSource(
  entry: string,
  file: string,
  code: string,
  track?: (file: string) => void,
) {
  if (entry === 'src/worker-script/index.js') {
    const init = "require('regenerator-runtime/runtime');";
    const start = code.indexOf("      if (typeof _lang === 'string') {");
    const end = code.indexOf('        data = _lang.data;', start);
    if (!code.includes(init) || start < 0 || end < 0) return code;
    const local =
      code.slice(0, start) +
      '      if (typeof _lang === "string") data=await adapter.language(lang,langPath,gzip); else {\n' +
      code.slice(end);
    return (
      local
        .replace(init, 'module.exports=function(){const exports={};')
        .replace("const isURL = require('is-url');", '')
        .replace("const env = require('../utils/getEnvironment')('type');", '')
        .replace(
          "const { log, setLogging } = require('../utils/log');",
          'let logging=false; const setLogging=v=>{logging=v},log=(...args)=>{if(logging)console.log(...args);};',
        )
        .replace(
          'res.resolve({ loaded: true });\n    });',
          'res.resolve({ loaded: true });\n    }).catch(error=>res.reject(String(error)));',
        ) + '\nreturn exports;};'
    );
  }
  const spawn = "require('./worker/node')";
  if (!code.includes(spawn)) return code;
  const require = createRequire(import.meta.url);
  const path = require.resolve('@tesseract.js-data/eng');
  const english = packageAssets(path, 'index.js', track).read(
    '4.0.0/eng.traineddata.gz',
    11 * 1024 ** 2,
  );
  const adapter =
    'require(' +
    adapterRequest(file, 'ml/ocr.js') +
    ').workers(require("./worker-script/index.js"),require("tesseract.js-core/tesseract-core.js").default,()=>Buffer.from("' +
    english.toString('base64') +
    '","base64"))';
  // There is no separate worker to swallow exceptions. Reject creation for
  // all startup errors (including missing languages), and await teardown.
  return code
    .replace(spawn, () => adapter)
    .replace('terminateWorker(worker);', 'await terminateWorker(worker);')
    .replace(/ else \{\s*throw Error\(data\);\s*\}/, '')
    .replace('.catch(() => {});', '.catch(workerResReject);');
}
