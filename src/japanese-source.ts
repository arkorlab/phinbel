import type { packageAssets } from './package-assets.js';

const id = JSON.stringify('phinbel:kuromojin.dict');

export function kuromojin(entry: string, code: string, assets: ReturnType<typeof packageAssets>) {
  if (entry === 'lib/kuromojin.js') {
    const at = code.indexOf(
      'const packageDictionaryPath = (0, defaultDictionaryPath_1.defaultDictionaryPath)();',
    );
    const end = code.indexOf('\n};', at);
    const start = code.indexOf('const load = (options) => {');
    const version = code.indexOf('const versionOf = (dictionary, options) =>');
    const select = code.indexOf('const selectTokenizer = (dictionary, options) =>');
    if (at < 0 || end <= at || start <= end || version <= start || select <= version) return code;
    // Keep the parsed static dictionary only. The library normally caches
    // the last 1000 inputs, tokens and custom dictionaries across all calls.
    // Each request gets its own analyzer and fresh token objects.
    return (
      code
        .slice(0, at)
        .replace('const defaultDictionaryPath_1 = require("./defaultDictionaryPath");', '') +
      'return ' +
      id +
      ';' +
      code.slice(end, start).replace('let loaded = null;', '') +
      'async function load(options){' +
      'const path=getDictionaryPath(options);' +
      'const dictionary=path===' +
      id +
      '?(loading??=loadDictionary_1.loadDictionary(path)):loadDictionary_1.loadDictionary(path);' +
      'return new LoadedDictionary(await dictionary);}\n' +
      code.slice(version, select) +
      'async function getTokenizer(options){const dictionary=await load(options);return dictionary.tokenizerOf(versionOf(dictionary,options));}\n' +
      'async function tokenize(text,options){return (await getTokenizer(options)).tokenizeForSentence(text);}\n'
    );
  }
  const start = code.indexOf('const nodePlatform = () => {');
  const end = code.indexOf('const browserPlatform = {');
  if (
    start < 0 ||
    end <= start ||
    !code.includes('fs.promises.readFile(path)') ||
    !code.includes('zlib.gunzip(data,')
  )
    return code;
  const dictionary = assets.read('dict/kuromojin.dict', 6 * 1024 * 1024);
  if (dictionary.toString('ascii', 0, 4) !== 'KMJD') return code;
  const notice = assets.read('dict/NOTICE.md').toString('utf8').replaceAll('*/', '* /');
  return (
    code.slice(0, start) +
    '/*! ' +
    notice +
    ' */\n' +
    'const nodePlatform=()=>({' +
    'read:async path=>path===' +
    id +
    '?Buffer.from("' +
    dictionary.toString('base64') +
    '","base64"):require("node:fs").promises.readFile(path),' +
    'gunzip:async data=>require("node:zlib").gunzipSync(data)' +
    '});\n' +
    code.slice(end)
  );
}
