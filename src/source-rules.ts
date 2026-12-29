import { dirname, join, relative, sep } from 'node:path';

import { parse } from 'es-module-lexer/js';

import { sourceRules } from './rules.js';

// Keep this filter narrow. The resolver also checks the real package name,
// version and file relative to its manifest before applying any edit.
const separator = String.raw`[\\/]`;
const files = new Set(
  sourceRules.flatMap(({ name, entries }) => entries.map((entry) => name + '/' + entry)),
);
export const sourceFilter = new RegExp(
  separator +
    'node_modules' +
    separator +
    '(' +
    [...files].map((path) => path.replaceAll('.', '\\.').replaceAll('/', separator)).join('|') +
    ')$',
);

function qstash(code: string) {
  // QStash wraps Node module names in a helper (_n, or e.g. $ after
  // minification). Only its local dev-server process needs these imports.
  // Workers already have a separate fetch-based dev-server health check.
  const helper =
    /(?:^|[\s,;])([\w$]+)\s*=\s*\(?([\w$]+)\)?\s*=>\s*(?:`node:\$\{\2\}`|['"]node:['"]\s*\+\s*\2)/.exec(
      code,
    );
  if (!helper) return code;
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

// A relative request works for nested dependencies and Turbopack, which
// treats absolute paths in JS source as server-root URLs.
function adapterRequest(file: string, path: string) {
  const adapter = join(import.meta.dirname, 'adapters', path);
  const id = relative(dirname(file), adapter).split(sep).join('/');
  return JSON.stringify('./' + id);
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

function xz(entry: string, file: string, code: string) {
  switch (entry) {
    case 'lib/lzma.inline.js':
      if (!code.includes("from './wasm/liblzma.inline.js'")) return code;
      return "export * from './lzma.browser.js'\nexport { initModule as ensureInlineInit } from './wasm/bindings.js'\n";
    case 'lib/wasm/stream.js':
      if (!code.includes('export function createXz(') || !code.includes('encoderInit')) return code;
      return "export { createXz, createUnxz } from './bindings.js'\n";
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
      .replace('os.cpus().length', '1');
  }

  // The older CoffeeScript builds loaded the addon directly or via node-gyp-build.
  const addon =
    /require\(['"]\.\.\/build\/Release\/(?:node-liblzma|node_libxz)\.node['"]\)|require\('node-gyp-build'\)\(binding_path\)/;
  if (!addon.test(code)) return code;
  return code
    .replace("binding_path = path.resolve(path.join(__dirname, '..'));", '')
    .replace(addon, () => 'require(' + binding + ')')
    .replace('os.cpus().length', '1');
}

export function rewriteSource(
  name: string,
  version: string,
  entry: string,
  file: string,
  code: string,
) {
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
