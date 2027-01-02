import { createRequire } from 'node:module';

import { compileSource } from './compile-source.js';
import { compilerRules } from './compiler-rules.js';
import { adapterRequest } from './package-assets.js';
import { packageRules, packageSource } from './package-source.js';
import { sourceRules } from './rules.js';

// Keep this filter narrow. The resolver also checks the real package name,
// version and file relative to its manifest before applying any edit.
const separator = String.raw`[\\/]`;
function filePattern(rules: typeof sourceRules) {
  const files = new Set(
    rules.flatMap(({ name, entries }) => entries.map((entry) => name + '/' + entry)),
  );
  return new RegExp(
    separator +
      'node_modules' +
      separator +
      '(' +
      [...files].map((path) => path.replaceAll('.', '\\.').replaceAll('/', separator)).join('|') +
      ')$',
  );
}

export const sourceFilter = filePattern(sourceRules);

export function moduleExportsProxy(file: string) {
  return (
    'const api = require(' +
    JSON.stringify(file) +
    '); module.exports = api["module.exports"] ?? api;'
  );
}

export function activeSourceFilter(rules: typeof sourceRules) {
  if (!rules.length) return;
  return rules.length === sourceRules.length ? sourceFilter : filePattern(rules);
}

const require = createRequire(import.meta.url);

function qstash(code: string) {
  // QStash wraps Node module names in a helper (_n, or e.g. $ after
  // minification). Only its local dev-server process needs these imports.
  // Workers already have a separate fetch-based dev-server health check.
  const helper =
    /(?:^|[\s,;])([\w$]+)\s*=\s*\(?([\w$]+)\)?\s*=>\s*(?:`node:\$\{\2\}`|['"]node:['"]\s*\+\s*\2)/.exec(
      code,
    );
  if (!helper) return code;
  const { parse } = require('es-module-lexer/js') as typeof import('es-module-lexer/js');
  const [imports] = parse(code);
  for (const item of imports.toReversed()) {
    if (item.type !== 'dynamic' || item.specifier !== undefined) continue;
    const call = code.slice(item.start, item.end);
    const match = /^([\w$]+)\(\s*['"](fs|http|https|os|child_process)['"]\s*\)$/.exec(call);
    if (!match || match[1] !== helper[1]) continue;
    code =
      code.slice(0, item.importStart) +
      'Promise.reject(new Error("QStash needs a separately running dev server on Workers."))' +
      code.slice(item.importEnd);
  }
  return code;
}

function agent(code: string) {
  if (!code.includes("require('child_process')")) return code;
  // Pageant and Cygwin use local executables. Keep the normal Client and
  // SFTP paths loadable and fail explicitly if a process is requested.
  return (
    code
      .replace(
        "require('child_process')",
        '{ exec: phinbelAgentError, execFile: phinbelAgentError, spawn: phinbelAgentError }',
      )
      .replace(/(?:path\.)?resolve\(__dirname, '\.\.', 'util\/pagent\.exe'\)/, "'pagent.exe'") +
    '\nfunction phinbelAgentError() { throw new Error("ssh2 cannot run Windows agent processes in a Worker") }\n'
  );
}

function bcryptjs(entry: string, code: string) {
  // The ESM and UMD builds already prefer Web Crypto. Remove only the
  // optional Node fallback, keeping the package's setRandomFallback behavior.
  if (!code.includes('return crypto.getRandomValues(new Uint8Array(len));')) return code;
  const fallback =
    /try \{\s*return (?:nodeCrypto|_crypto\.default)\.randomBytes\(len\);\s*\} catch \{\}/;
  if (!fallback.test(code)) return code;
  if (entry === 'index.js') {
    const node = 'import nodeCrypto from "crypto";';
    return code.includes(node) ? code.replace(node, '').replace(fallback, '') : code;
  }
  const amd = 'define(["crypto"], function (_crypto) {';
  const cjs = 'factory(exports, require("crypto"));';
  if (!code.includes(amd) || !code.includes(cjs)) return code;
  return code
    .replace(amd, 'define([], function (_crypto) {')
    .replace(cjs, 'factory(exports, global.crypto);')
    .replace(fallback, '');
}

function randomString(file: string, code: string) {
  // Replace the entire Node preamble as a unit. In 5.x the packaged
  // browser entry can return a string from the async hex/base64 API.
  const bytes = adapterRequest(file, 'random/bytes.cjs');
  const common = "const crypto = require('crypto');";
  const sync = 'const crypto = { randomBytes: require(' + bytes + ') };';
  if (code.startsWith("'use strict';\n" + common)) return code.replace(common, () => sync);

  const asyncBytes = 'const randomBytesAsync = async size => crypto.randomBytes(size);';
  const promisify = '\n\nconst randomBytesAsync = promisify(crypto.randomBytes);';
  const cjs = "const {promisify} = require('util');\n" + common + promisify;
  if (code.startsWith("'use strict';\n" + cjs))
    return code.replace(cjs, () => sync + '\n' + asyncBytes);
  const esm = "import {promisify} from 'util';\nimport crypto from 'crypto';" + promisify;
  const loader = 'import randomBytes from ' + bytes + ';\n';
  if (code.startsWith(esm))
    return code.replace(esm, () => loader + 'const crypto = { randomBytes };\n' + asyncBytes);
  const core = "import {createStringGenerator, createAsyncStringGenerator} from './core.js';";
  const node =
    "import {promisify} from 'node:util';\nimport {randomBytes} from 'node:crypto';\n" +
    core +
    '\n\nconst randomBytesAsync = promisify(randomBytes);';
  return code.replace(
    node,
    () => loader + core + '\nconst randomBytesAsync = async size => randomBytes(size);',
  );
}

function crypto(code: string, file: string) {
  // Leave ssh2's own JS implementation and capability checks in charge.
  // Its optional addon and Emscripten loader cannot run in a Worker.
  const request = adapterRequest(file, 'ssh2-poly1305.cjs');
  return code
    .replace(
      /try \{\s*binding = require\('\.\/crypto\/build\/Release\/sshcrypto\.node'\);[^;]+;\s*\} catch \{\}/,
      '',
    )
    .replace("require('./crypto/poly1305.js')", () => 'require(' + request + ')');
}

function keyParser(code: string) {
  // ssh2-streams ships a fallback for hosts that forbid new Function.
  // Select it before bundling so an Edge build never sees the code generator.
  return code
    .replace(/require\(__dirname \+ '\/(buffer-helpers|constants|jsbn\.js)'\)/g, "require('./$1')")
    .replace(
      /try \{\s*var code = \[\s*'return function genOpenSSLRSAPriv[\s\S]*?return new Function\([^;]+;\s*\} catch \(ex\) \{/,
      '{',
    );
}

// The ESM releases share this complete preamble. Check the sequence before
// removing any imports so a customized loader cannot be partially rewritten.
const xzLoader = [
  'const __filename = fileURLToPath(import.meta.url);',
  'const __dirname = path.dirname(__filename);',
  'const require = createRequire(import.meta.url);',
  "const bindingPath = path.resolve(path.join(__dirname, '..'));",
  "const liblzma = require('node-gyp-build')(bindingPath);",
].join('\n');

// CoffeeScript emits a separate assignment for the native binding. Match the
// assignment too, so a mention of the addon in a string isn't a loader.
const legacyXZLoader =
  /^([ \t]*liblzma = )(?:require\(['"]\.\.\/build\/Release\/(?:node-liblzma|node_libxz)\.node['"]\)|require\('node-gyp-build'\)\(binding_path\));/m;

export function isLegacyXZWrapper(code: string) {
  return legacyXZLoader.test(code);
}

function xz(entry: string, file: string, code: string) {
  switch (entry) {
    case 'lib/lzma.inline.js':
      if (!code.includes("from './wasm/liblzma.inline.js'")) return code;
      return "export * from './lzma.browser.js'\nexport { initModule as ensureInlineInit } from './wasm/bindings.js'\n";
    case 'lib/wasm/stream.js':
      if (!code.includes('export function createXz(') || !code.includes('encoderInit')) return code;
      return "export { createXz, createUnxz } from './bindings.js'\n";
    case 'lib/wasm/decompress.js':
      // Before 5.0.1 the public wrapper accepted options but discarded
      // them before calling the decoder. Only change that wrapper.
      return code.replace(
        /(export async function unxzAsync\(buffer, _opts\) \{[^{}]*?return streamBufferDecode\(input)\);/,
        '$1, _opts?.memlimit);',
      );
    case 'lib/wasm/bindings.js': {
      if (!code.includes("import('./liblzma.js')")) return code;
      const browser = adapterRequest(file, 'xz/browser.js');
      return [
        "import { createLZMAError } from '../errors.js'",
        'import { bindings } from ' + browser,
        'export * from ' + browser,
        'export const { easyBufferEncode, streamBufferDecode, validateMemlimit, createXz, createUnxz } = bindings(createLZMAError)',
      ].join('\n');
    }
  }
  const binding = adapterRequest(file, 'xz/binding.js');
  const normalized = code.replaceAll('\r\n', '\n');
  if (normalized.includes(xzLoader)) {
    return normalized
      .replace(xzLoader, () => 'import * as liblzma from ' + binding + ';')
      .replace(/^import .* from 'node:(?:os|path|url|module)';$/gm, '')
      // In 2.0.0–5.0.0 the Node wrapper's option list ends at flushFlag.
      .replace(
        /(flushFlag: opts\.flushFlag \?\? liblzma\.LZMA_RUN,)(?=\s*};)/,
        '$1 memlimit: opts.memlimit,',
      )
      .replace('os.cpus().length', '1');
  }

  if (!isLegacyXZWrapper(code)) return code;
  return code
    .replace("binding_path = path.resolve(path.join(__dirname, '..'));", '')
    .replace(legacyXZLoader, (_, prefix) => prefix + 'require(' + binding + ');')
    .replace('os.cpus().length', '1');
}

export function rewriteSource(
  name: string,
  version: string,
  entry: string,
  file: string,
  code: string,
  track?: (file: string) => void,
) {
  if (
    compilerRules.some(
      (r) => r.name === name && r.entries.includes(entry) && r.versions.includes(version),
    )
  ) {
    code = compileSource(name, code, adapterRequest(file, 'generated.js'));
  }
  if (
    packageRules.some(
      (r) => r.name === name && r.entries.includes(entry) && r.versions.includes(version),
    )
  )
    return packageSource(name, version, entry, file, code, track);
  if (name === 'd3-dsv') {
    const start = code.indexOf('function objectConverter(columns) {\n  return new Function(');
    const end = code.indexOf('\n}', start);
    if (start < 0 || end < 0) return code;
    return (
      code.slice(0, start) +
      'function objectConverter(columns) {\n  const names = columns.slice();\n  return row => Object.fromEntries(names.map((key, i) => [key, row[i] || ""]));' +
      code.slice(end)
    );
  }
  if (name === 'safer-buffer') {
    // Preserve the package's own filtering of SlowBuffer and unsafe allocators.
    // Workers expose no private V8 string-size limit through process.binding.
    const loader = "var buffer = require('buffer')";
    const limit = "safer.kStringMaxLength = process.binding('buffer').kStringMaxLength";
    if (!code.includes(loader + '\nvar Buffer = buffer.Buffer') || !code.includes(limit))
      return code;
    return code
      .replace(
        loader,
        () => 'var buffer = require(' + adapterRequest(file, 'safe-buffer.cjs') + ')',
      )
      .replace(limit, '');
  }
  if (name === 'ulid') {
    // v2 checks window before falling back to Node. Keep user-supplied
    // generators intact and defer the random read until an ID is requested.
    const loader = 'nodeCrypto = require("crypto");';
    const byte = 'nodeCrypto.randomBytes(1).readUInt8()';
    if (!code.includes(loader) || !code.includes(byte)) return code;
    return code
      .replace(loader, 'nodeCrypto = globalThis.crypto;')
      .replace(byte, 'nodeCrypto.getRandomValues(new Uint8Array(1))[0]');
  }
  if (name === 'bcryptjs') return bcryptjs(entry, code);
  if (name === 'argon2') {
    return code.replace(
      'const gypBuild = require("node-gyp-build");\n\nconst { hash: bindingsHash } = gypBuild(__dirname);',
      () =>
        'const { hash: bindingsHash } = require(' +
        adapterRequest(file, 'argon2-binding.cjs') +
        ');',
    );
  }
  if (name === 'bcrypt') {
    const loader =
      "const path = require('path');\nconst bindings = require('node-gyp-build')(path.resolve(__dirname));";
    return code.replace(
      loader,
      () => 'const bindings = require(' + adapterRequest(file, 'bcrypt.cjs') + ');',
    );
  }
  if (name === '@node-rs/bcrypt') {
    const binding = adapterRequest(file, 'bcrypt.cjs');
    return entry === 'browser-entry.js'
      ? code.replace("from '@node-rs/bcrypt-wasm32-wasi'", () => 'from ' + binding)
      : code.replace("require('./binding')", () => 'require(' + binding + ')');
  }
  if (name === 'snappy' || name === '@napi-rs/lzma') {
    const binding = adapterRequest(
      file,
      name === 'snappy' ? 'codecs/snappy.cjs' : 'codecs/lzma.cjs',
    );
    return code
      .replace(
        "import * as binding from '" +
          (name === 'snappy' ? '@napi-rs/snappy' : name) +
          "-wasm32-wasi'",
        () => 'import * as binding from ' + binding,
      )
      .replace(/require\('\.\/index(?:\.js)?'\)/, () => 'require(' + binding + ')');
  }
  if (name === 'lzma-native') {
    const binding = adapterRequest(file, 'codecs/lzma-native.cjs');
    return code
      .replace("require('node-gyp-build')(__dirname)", () => 'require(' + binding + ')')
      .replace("var stream = require('readable-stream');", "var stream = require('node:stream');")
      .replace('setImmediate(() => {', 'queueMicrotask(() => {');
  }
  if (name === 'lzma') {
    return code.replace(
      'require(require("path").join(__dirname, "src" ,"lzma_worker.js"))',
      "require('./src/lzma_worker.js')",
    );
  }
  if (name === 'crypto-random-string') {
    if (entry !== 'browser.js') return randomString(file, code);
    // v5 passes a synchronous hex/base64 callback to both factories. Keep
    // the synchronous generator and all byte generation as published.
    if (
      !code.includes('export default createStringGenerator(specialRandomBytes, getRandomValues);')
    )
      return code;
    return code.replace(
      'export const cryptoRandomStringAsync = createAsyncStringGenerator(specialRandomBytes, getRandomValues);',
      'export const cryptoRandomStringAsync = createAsyncStringGenerator(async (...args) => specialRandomBytes(...args), getRandomValues);',
    );
  }
  if (name === 'node-liblzma') return xz(entry, file, code);
  if (name === '@upstash/qstash') return qstash(code);
  if (name === 'ssh2-sftp-client') {
    return code.replace(
      /const \{ version: packageVersion \} = JSON\.parse\(\s*fs\.readFileSync\(fileURLToPath\(new URL\('\.\.\/package\.json', import\.meta\.url\)\), 'utf8'\),\s*\);/,
      'const packageVersion = ' + JSON.stringify(version) + ';',
    );
  }
  switch (entry) {
    case 'lib/agent.js':
      return agent(code);
    case 'lib/server.js':
      // The Worker global returns a number. ssh2 refreshes a Node timer
      // on every packet after authentication, including SFTP requests.
      if (!code.includes('kaTimer.refresh()') || code.includes("require('node:timers')"))
        return code;
      return code.replace(
        "'use strict';",
        "'use strict';\nconst {setInterval, clearInterval} = require('node:timers');",
      );
    case 'lib/protocol/constants.js':
      return code.replace(/try \{\s*cpuInfo = require\('cpu-features'\)\(\);\s*\} catch \{\}/, '');
    case 'lib/protocol/zlib.js':
      return code.replace(
        'const ZlibHandle = createInflate()._handle.constructor;',
        () => 'const ZlibHandle = require(' + adapterRequest(file, 'ssh2-zlib.cjs') + ');',
      );
    case 'lib/protocol/crypto.js':
      return crypto(code, file);
    case 'lib/SFTP/Stats.js':
    case 'lib/sftp.js':
      return code.replace(
        /(?:require\('fs'\)\.constants \|\| )?process\.binding\('constants'\)/,
        "require('fs').constants",
      );
    case 'lib/keyParser.js':
      return keyParser(code);
    case 'lib/node-fs-compat.js':
    case 'lib/protocol/node-fs-compat.js':
      return code.replace("new Function('return 2n ** 32n')()", '(2n ** 32n)');
    default:
      return code;
  }
}
