import { compilerRules } from './compiler-rules.js';
import { packageRules } from './package-source.js';
import { serverEntries } from './server-entries.js';
// Only group published versions with the same entry, API and runtime requirements.
// Keep gaps and prereleases explicit. A new patch needs verification too.
function patches(minor: string, first: number, last: number) {
  return Array.from({ length: last - first + 1 }, (_, i) => minor + '.' + (first + i));
}

// Runtime modules have no package version. A rule without a portable path
// requires an existing Node module and only supplements its missing APIs.
interface RuntimeRule {
  name: string;
  sources: string[];
  host: string;
  native: string;
  nativeReason: string;
  commonjs?: boolean;
  tracked?: string;
  portable?: string;
  reason?: string;
}
export const runtimeRules: RuntimeRule[] = [
  {
    name: 'node:buffer',
    host: 'node:buffer',
    commonjs: true,
    sources: ['node:buffer', 'buffer'],
    portable: 'adapters/node/buffer.js',
    native: 'adapters/node/native-buffer.js',
    reason:
      'Use the bundled Buffer with byte copying, string length and Latin-1 checks, plus Blob text streams.',
    nativeReason: 'Keep native buffers and supply missing byte, string and Blob helpers.',
  },
  {
    name: 'node:fs',
    host: 'node:fs',
    commonjs: true,
    sources: ['node:fs', 'fs'],
    native: 'adapters/node/native-fs.js',
    tracked: 'adapters/node/native-locked-fs.js',
    nativeReason:
      'Keep the Worker filesystem and add temporary files, Blob streams and line reading.',
  },
  {
    name: 'node:fs/promises',
    host: 'node:fs/promises',
    commonjs: true,
    sources: ['node:fs/promises', 'fs/promises'],
    native: 'adapters/node/native-fs-promises.js',
    tracked: 'adapters/node/native-locked-fs-promises.js',
    nativeReason: 'Use native file handles with line reading and exclusive temporary files.',
  },
  {
    name: 'node:util',
    host: 'node:util',
    commonjs: true,
    sources: ['node:util', 'util'],
    native: 'adapters/node/native-util.js',
    nativeReason:
      'Keep native utilities and supply argument parsing, comparison and async helpers.',
  },
  {
    name: 'node:module',
    host: 'node:module',
    commonjs: true,
    sources: ['node:module', 'module'],
    native: 'adapters/node/native-module.js',
    nativeReason:
      'Keep the native loader and supplement built-in resolution, package lookup, source maps and type stripping.',
  },
  ...['readline', 'readline/promises'].map((id) => ({
    name: 'node:' + id,
    host: 'node:events',
    commonjs: true,
    sources: ['node:' + id, id],
    portable: 'adapters/node/' + id.replace('/', '-') + '.js',
    native: 'adapters/node/native-' + id.replace('/', '-') + '.js',
    reason: 'Read lines from Worker streams with the bundled event emitter.',
    nativeReason: 'Use native events for the missing readline interface.',
  })),
  {
    name: 'node:stream/web',
    host: 'node:stream/web',
    commonjs: true,
    sources: ['node:stream/web', 'stream/web'],
    portable: 'adapters/node/stream-web.js',
    native: 'adapters/node/native-stream-web.js',
    reason: 'Use Worker Web Streams with optional cloning in ReadableStreamTee.',
    nativeReason: 'Keep native Web Streams and supply the missing ReadableStreamTee helper.',
  },
  {
    name: 'node:zlib',
    host: 'node:zlib',
    sources: ['node:zlib', 'zlib'],
    portable: 'adapters/zlib/index.js',
    native: 'adapters/zlib/native.js',
    reason: 'Use the portable compression and ZIP adapter.',
    nativeReason: 'Keep native zlib and supply missing ZIP and CRC-32C exports.',
  },
  {
    name: 'node:zlib/iter',
    host: 'node:zlib',
    sources: ['node:zlib/iter', 'zlib/iter'],
    portable: 'adapters/zlib/iter-index.js',
    native: 'adapters/zlib/native-iter.js',
    reason: 'Use iterable compression transforms with portable codecs.',
    nativeReason: 'Use iterable compression transforms with native codecs.',
  },
  {
    name: 'node:stream/iter',
    host: 'node:stream',
    sources: ['node:stream/iter', 'stream/iter'],
    portable: 'adapters/zlib/streams-index.js',
    native: 'adapters/zlib/native-streams.js',
    reason: 'Use the iterable stream adapter with portable streams.',
    nativeReason: 'Use the iterable stream adapter with native streams.',
  },
];
export const runtimeSources = new Map(
  runtimeRules.flatMap((rule) => rule.sources.map((source) => [source, rule] as const)),
);

// These packages have usable public APIs, but individual files load native
// code or development-only modules. Preserve their original entry points.
interface SourceRule {
  compiler?: boolean;
  name: string;
  versions: readonly string[];
  entries: readonly string[];
  needsNode: boolean;
  unverifiedReason?: string;
  /** A verified root can be absent when the release built its JS at installation. */
  missingReplacement?: string;
  /** This ESM entry explicitly exports its require() result as 'module.exports'. */
  requireModuleExports?: boolean;
  reason: string;
}

const ssh = {
  name: 'ssh2',
  needsNode: true,
  reason:
    'Use the SSH library’s JS implementation, portable helpers and Node-compatible keepalive timers.',
};

const streams = {
  name: 'ssh2-streams',
  needsNode: true,
  reason:
    'Use public file constants and bundled SSH stream helpers without runtime code generation.',
};

const qstashEntries = [
  'index',
  'cloudflare',
  'h3',
  'hono',
  'nextjs',
  'solidjs',
  'svelte',
  'workflow',
].map((stem) => stem + '.js');

const xz = {
  name: 'node-liblzma',
  needsNode: true,
  reason: 'Run the installed XZ stream API with a JS codec in place of its native binding.',
};

export const xzImportOnly = ['2.0.0', '2.0.3'];
// These releases declared a CoffeeScript build output as their main file.
// Keep the normal source edit if installation produced the wrapper.
const legacyXZ = { ...xz, missingReplacement: 'adapters/xz/legacy.cjs' };
export const xzMissing = [
  {
    ...legacyXZ,
    entries: ['lib/XzStream.js'],
    versions: ['0.4.1-rc6', '0.4.1-rc7', '0.4.1-rc8', ...patches('0.4', 2, 5), '0.4.5-1'],
  },
  { ...legacyXZ, entries: ['lib/lzma.js'], versions: ['1.0.1', '1.0.2', '1.1.4', '1.1.5'] },
];
const xzEarlyWeb = [
  '3.0.0',
  ...patches('3.1', 0, 2),
  ...patches('3.2', 0, 1),
  ...patches('4.0', 0, 2),
  '5.0.0',
];
const xzWeb = [...patches('5.0', 1, 3), ...patches('5.1', 0, 6), '5.2.0'];
const xzBrowser = {
  name: xz.name,
  entries: ['lib/lzma.inline.js', 'lib/wasm/bindings.js', 'lib/wasm/stream.js'],
  needsNode: false,
  reason: 'Use the portable XZ codec without fetching or compiling WebAssembly at runtime.',
};

const ulid2 = {
  name: 'ulid',
  needsNode: false,
  reason: 'Use Worker Web Crypto when ULID cannot find window.crypto.',
};

export const sourceRules: readonly SourceRule[] = [
  // A file may need both code-generation and package-specific edits.
  // Report one finding, including the stricter host requirements.
  ...compilerRules.filter(
    (c) =>
      !packageRules.some(
        (p) =>
          p.name === c.name &&
          c.versions.every((v) => p.versions.includes(v)) &&
          c.entries.every((e) => p.entries.includes(e)),
      ),
  ),
  ...packageRules,
  {
    name: 'argon2',
    versions: ['0.45.3'],
    entries: ['argon2.cjs'],
    needsNode: true,
    reason: 'Keep PHC serialization and verification with the JavaScript Argon2 implementation.',
  },
  {
    name: 'lzma-native',
    versions: ['8.0.6'],
    entries: ['index.js'],
    needsNode: true,
    reason: 'Use the published stream wrappers with a buffered JavaScript XZ codec.',
  },
  ...[
    { name: 'snappy', version: '7.4.4', description: 'Snappy', entries: ['browser-entry.js'] },
    {
      name: '@napi-rs/lzma',
      version: '1.5.3',
      description: 'LZMA, LZMA2 and XZ',
      entries: ['browser-entry.js', 'xz.browser.js', 'lzma.browser.js', 'lzma2.browser.js'],
    },
  ].flatMap(({ name, version, description, entries }) => {
    const base = {
      name,
      versions: [version],
      reason:
        'Keep the package’s public ' +
        description +
        ' API and stream wrappers with a portable codec.',
    };
    return [
      { ...base, entries, needsNode: false },
      {
        ...base,
        entries: name === 'snappy' ? ['main.js'] : ['main.js', 'xz.js', 'lzma.js', 'lzma2.js'],
        needsNode: true,
      },
    ];
  }),
  {
    name: 'd3-dsv',
    versions: ['3.0.2'],
    entries: ['dist/d3-dsv.mjs'],
    needsNode: false,
    reason: 'Create DSV rows directly from the column headers without dynamic code generation.',
  },
  {
    name: 'bcrypt',
    versions: ['6.0.0'],
    entries: ['bcrypt.js'],
    needsNode: true,
    unverifiedReason: 'Native bcrypt needs a Node.js addon. Review an explicit JS adapter.',
    reason: 'Preserve the bcrypt wrapper and use the portable bcryptjs binding.',
  },
  {
    name: '@node-rs/bcrypt',
    versions: ['2.0.0'],
    entries: ['index.js', 'browser-entry.js'],
    needsNode: false,
    reason: 'Keep the argument and cancellation handling without the native or WASI binding.',
  },
  {
    name: 'lzma',
    versions: ['2.3.2'],
    entries: ['index.js'],
    needsNode: false,
    reason: 'Bundle the existing JS codec through a static relative request.',
  },
  {
    name: 'safer-buffer',
    versions: [...patches('2.0', 0, 2), ...patches('2.1', 0, 2)],
    entries: ['safer.js'],
    needsNode: false,
    reason: 'Keep the restricted Buffer API without Node buffer or a private process binding.',
  },
  {
    ...ulid2,
    versions: ['2.0.0', '2.0.1'],
    entries: ['dist/ulid.umd.js', 'dist/ulid.es.js'],
  },
  {
    ...ulid2,
    versions: patches('2.2', 0, 3),
    entries: ['lib/index.umd.js', 'lib/index.js'],
  },
  {
    ...ulid2,
    versions: ['2.3.0', '2.4.0'],
    entries: ['dist/index.umd.js', 'dist/index.esm.js'],
  },
  {
    name: 'bcryptjs',
    versions: patches('3.0', 0, 3),
    entries: ['index.js', 'umd/index.js'],
    needsNode: false,
    reason: 'Keep bcryptjs’s Web Crypto path without importing the optional Node crypto fallback.',
  },
  {
    name: 'crypto-random-string',
    versions: [
      '1.0.0',
      '2.0.0',
      '3.0.0',
      '3.0.1',
      '3.1.0',
      '3.2.0',
      '3.3.0',
      '3.3.1',
      '4.0.0',
      '5.0.0',
    ],
    entries: ['index.js'],
    needsNode: false,
    reason: 'Keep the package’s alphabets and async API with random bytes from Web Crypto.',
  },
  {
    name: 'crypto-random-string',
    versions: ['5.0.0'],
    entries: ['browser.js'],
    needsNode: false,
    reason: 'Return a Promise for the browser generator’s async hex and base64 calls.',
  },
  ...xzMissing,
  {
    ...xz,
    versions: ['0.4.1-rc4', '0.4.1-rc5', '0.5.0'],
    entries: ['lib/XzStream.js'],
  },
  {
    ...xz,
    versions: [
      '1.0.0',
      '1.0.3',
      ...Array.from({ length: 12 }, (_, i) => '1.0.4-' + (i + 1)),
      '1.0.4',
      ...patches('1.1', 6, 9),
      ...xzImportOnly,
      '2.1.0',
      '2.2.0',
      ...xzEarlyWeb,
      ...xzWeb,
    ],
    entries: ['lib/lzma.js'],
  },
  {
    ...xzBrowser,
    versions: xzEarlyWeb,
    entries: [...xzBrowser.entries, 'lib/wasm/decompress.js'],
  },
  { ...xzBrowser, versions: xzWeb },
  {
    ...ssh,
    versions: [...patches('0.2', 1, 25), ...patches('0.3', 0, 6)],
    entries: ['lib/agent.js', 'lib/SFTP/Stats.js'],
  },
  {
    ...ssh,
    versions: [
      ...patches('0.4', 0, 15),
      ...patches('0.5', 0, 5),
      ...patches('0.6', 0, 2),
      ...patches('0.7', 0, 2),
      ...patches('0.8', 0, 9),
    ],
    entries: ['lib/agent.js'],
  },
  {
    ...ssh,
    versions: [...Array.from({ length: 18 }, (_, i) => '1.' + i + '.0'), '2.0.0'],
    entries: [
      'lib/agent.js',
      'lib/server.js',
      'lib/protocol/constants.js',
      'lib/protocol/crypto.js',
      'lib/protocol/zlib.js',
      'lib/protocol/node-fs-compat.js',
    ],
  },
  {
    ...streams,
    versions: [
      ...patches('0.0', 1, 23),
      ...patches('0.1', 0, 16),
      ...patches('0.1', 18, 20),
      ...patches('0.2', 0, 1),
    ],
    entries: ['lib/sftp.js'],
  },
  {
    ...streams,
    versions: [...patches('0.3', 0, 3), ...patches('0.4', 0, 4)],
    entries: ['lib/sftp.js', 'lib/keyParser.js'],
  },
  {
    ...streams,
    versions: patches('0.4', 5, 10),
    entries: ['lib/sftp.js', 'lib/keyParser.js', 'lib/node-fs-compat.js'],
  },
  {
    name: 'ssh2-sftp-client',
    versions: ['13.0.1'],
    entries: ['src/index.js'],
    needsNode: true,
    requireModuleExports: true,
    reason: 'Read the SFTP client version from its installed manifest at build time.',
  },
  ...Object.entries({
    '2.11.0': 'LB3C5PJP',
    '2.11.1': 'T3Z5YUS4',
    '2.11.2': '57IMTGXL',
    '2.11.3': 'JYPXGFWX',
    '2.12.0': 'F7X2AQ7W',
    '2.12.1': '3COZKJMH',
    '2.12.2-canary.0': 'LZQXRUUU',
    '2.12.2': 'QZWHOQRG',
    '2.13.0': 'YEDZVUOH',
  }).map(([version, chunk]) => ({
    name: '@upstash/qstash',
    versions: [version],
    entries: [...qstashEntries, 'chunk-' + chunk + '.mjs'],
    needsNode: false,
    reason: 'Keep the QStash Worker client without dynamic imports for its Node-only dev server.',
  })),
];

interface RuleGroup {
  name: string;
  versions: readonly string[];
  entry: string;
  /** Relative to the source package, a Phinbel dependency, or a shipped adapter. */
  strategy: 'bundled' | 'package' | 'adapter';
  replacement: string;
  /** Some entries delegate their API to a separately versioned dependency. */
  variant?: { dependency: string; versions: readonly string[]; replacement: string };
  needsBuffer: boolean;
  needsStream?: boolean;
  preferNode?: boolean;
  unverifiedReason?: string;
  reason: string;
}

// The same checksum API can use the stream polyfill already bundled for zlib
// when a compatible Worker is reached through a classic script.
export const crcStream = {
  native: 'adapters/crc-stream.cjs',
  portable: 'adapters/crc-stream-portable.cjs',
};

const fast = {
  strategy: 'bundled',
  entry: 'loader.js',
  replacement: 'impls/js_crc32c.js',
  needsBuffer: true,
  reason: 'Select the JS implementation before the loader computes a dynamic require.',
} as const;

const mask = {
  strategy: 'bundled',
  entry: 'index.js',
  replacement: 'fallback.js',
  needsBuffer: false,
  reason: 'Use the JS mask and unmask functions without loading a native addon.',
} as const;

const validate = {
  name: 'utf-8-validate',
  strategy: 'bundled',
  entry: 'index.js',
  replacement: 'fallback.js',
  reason: 'Select the bundled JS UTF-8 validator instead of loading a native addon.',
} as const;

const crc = {
  name: 'crc-universal',
  strategy: 'bundled',
  entry: 'index.js',
  needsBuffer: false,
  reason: 'Use the bundled JS crc32 function without resolving crc-native.',
} as const;

// Both libraries publish a browser implementation, but it keeps the high
// bytes on overflow. Preserve the native width semantics on both roots.
function bigint(name: string, versions: string[], legacy = false, dir = 'dist'): RuleGroup[] {
  return ['node.js', 'browser.js'].map((file) => ({
    name,
    versions,
    entry: dir + '/' + file,
    strategy: 'adapter',
    replacement: legacy ? 'adapters/bigint-legacy.cjs' : 'adapters/bigint-buffer.cjs',
    needsBuffer: false,
    reason: 'Keep the low bytes of the magnitude when writing a fixed-width Buffer.',
  }));
}

const bigint2 = {
  name: '@vekexasia/bigint-buffer2',
  versions: [...patches('1.0', 0, 5), '1.1.0', '1.1.1'],
  strategy: 'adapter',
  needsBuffer: false,
  reason: 'Use typed arrays with the native two’s-complement truncation behavior.',
} as const;

const nodeRsBrowser = ['1.9.1', '1.9.2', ...patches('1.10', 0, 4), ...patches('1.10', 6, 8)];
const nodeRs = {
  name: '@node-rs/crc32',
  strategy: 'adapter',
  needsBuffer: false,
  reason: 'Adapt crc-32 to the unsigned crc32 and crc32c APIs without native or WASI bindings.',
} as const;

const progressive = {
  name: 'sse4_crc32',
  entry: 'sse4_crc32.js',
  strategy: 'adapter',
  needsBuffer: false,
  reason: 'Use the matching incremental CRC-32C API without hardware acceleration.',
} as const;

const randomValues = {
  name: 'get-random-values',
  strategy: 'adapter',
  entry: 'index.js',
  needsBuffer: false,
  reason: 'Fill the caller’s typed array with Web Crypto without loading Node crypto.',
} as const;

const csprng = {
  name: '@lukeed/csprng',
  strategy: 'adapter',
  versions: ['1.0.0', '1.0.1', '1.1.0'],
  needsBuffer: false,
  reason: 'Fill a Buffer with Web Crypto while preserving the Node randomBytes API.',
} as const;

// Some browser entries depend on Browserify globals. Match those files
// too when the host selects them instead of the Node loader.
function commonjs(
  name: string,
  versions: string[],
  adapter: string,
  reason: string,
  entries = ['index.js'],
): RuleGroup[] {
  return entries.map((entry) => ({
    name,
    versions,
    entry,
    strategy: 'adapter',
    replacement: 'adapters/' + adapter + '.cjs',
    needsBuffer: false,
    reason,
  }));
}

function ulid(name: string, versions: string[]): RuleGroup[] {
  return ['index.cjs', 'index.js'].map((file) => ({
    name,
    versions,
    entry: 'dist/node/' + file,
    strategy: 'bundled',
    replacement: 'dist/browser/' + file,
    needsBuffer: false,
    reason: 'Use the bundled Web Crypto ULID generator without importing Node crypto.',
  }));
}

const randomBytesReason =
  'Provide random bytes and callbacks without Node crypto or process.nextTick.';
const bufferCrcReason =
  'Keep the big-endian Buffer, signed and unsigned CRC-32 APIs without Node buffer.';
const urlReason = 'Encode and decode URL-safe Base64 without a global Buffer or Node imports.';
const zstdReason =
  'Use the JavaScript Zstandard codec for compression and decompression without a native addon.';

function dual(name: string, versions: string[], adapter: string, reason: string): RuleGroup[] {
  return [
    ...commonjs(name, versions, adapter, reason, ['dist/index.cjs']),
    {
      name,
      versions,
      entry: 'dist/index.mjs',
      strategy: 'adapter',
      replacement: 'adapters/' + adapter + '.js',
      needsBuffer: false,
      reason,
    },
  ];
}

const nanoid = {
  name: 'nanoid',
  strategy: 'bundled',
  needsBuffer: false,
  reason: 'Select the Web Crypto generator without the Node random pool.',
} as const;
const nanoidLegacy = {
  name: 'nanoid',
  strategy: 'adapter',
  entry: 'index.js',
  needsBuffer: false,
  reason: 'Keep the callable Nano ID API and its original alphabet using Web Crypto.',
} as const;
const nanoid1Browser = [
  ...patches('1.0', 5, 7),
  '1.1.0',
  '1.1.1',
  ...patches('1.2', 0, 6),
  ...patches('1.3', 0, 4),
];
const nanoid2 = [...patches('2.0', 0, 4), ...patches('2.1', 0, 11)];
const nanoid3Original = [...patches('3.0', 0, 2), ...patches('3.1', 0, 7)];
const nanoid3Early = patches('3.1', 8, 16);
const nanoid3BrowserCjs = ['3.1.25', '3.1.26', '3.1.28', '3.1.29'];
const nanoid3Production = ['3.1.17', '3.1.18', ...patches('3.1', 20, 24), ...nanoid3BrowserCjs];
const nanoid3NewAlphabet = [...patches('3.1', 30, 32), '3.2.0'];
const nanoidDual = [...patches('3.3', 1, 4), ...patches('3.3', 6, 20)];

function nanoidAdapter(versions: string[], entries: string[], adapter: string): RuleGroup[] {
  return entries.map((entry) => ({
    ...nanoidLegacy,
    versions,
    entry,
    replacement: 'adapters/nanoid/' + adapter,
    reason: 'Keep the Nano ID alphabet and generator API without process.env or Node crypto.',
  }));
}

const uuid = {
  name: 'uuid',
  strategy: 'bundled',
  needsBuffer: false,
  reason: 'Use the package’s Web Crypto entry without importing Node crypto.',
} as const;
const uuidCallable = {
  name: 'uuid',
  entry: 'uuid.js',
  strategy: 'adapter',
  needsBuffer: false,
  reason: 'Keep the callable uuid root, byte outputs and legacy v1 clock using Web Crypto.',
} as const;
const uuid7 = ['7.0.0-beta.0', ...patches('7.0', 0, 3), '7.0.2-beta.0'];
const uuid8 = [
  '8.0.0-beta.0',
  '8.0.0',
  '8.1.0',
  '8.2.0-beta.0',
  '8.2.0',
  '8.3.0-beta.0',
  ...patches('8.3', 0, 2),
  '8.3.2-beta.0',
];
const uuid9And10 = ['9.0.0-beta.0', '9.0.0', '9.0.1', '10.0.0'];
const uuid11 = ['11.0.0-0', ...patches('11.0', 0, 5), '11.1.0', '11.1.1'];

const awsPreview = [
  '0.1.0-preview.1',
  '0.1.0-preview.2',
  '0.1.0-preview.3',
  '0.1.0-preview.4',
  '1.0.0-alpha.1',
  '1.0.0-alpha.2',
  '1.0.0-alpha.3',
  '1.0.0-beta.1',
  '1.0.0-beta.2',
  '1.0.0-beta.3',
  '1.0.0-gamma.1',
];
// These releases advertised a module field but omitted dist/es from npm.
export const awsCjsOnly = ['1.0.0-gamma.2', '1.0.0-gamma.3', '1.0.0-gamma.4'];
const awsGamma = [...awsCjsOnly, '1.0.0-gamma.5', '1.0.0-gamma.6', '1.0.0-gamma.7'];
const awsAfterGamma = [
  '1.0.0-rc.1',
  '1.0.0-rc.2',
  '1.0.0-rc.3',
  '1.0.0-rc.8',
  '3.0.0',
  '3.1.0',
  '3.4.0',
  '3.4.1',
  '3.6.1',
  '3.10.0',
  '3.12.0',
  '3.13.1',
  '3.18.0',
  '3.20.0',
  '3.22.0',
  '3.23.0',
  '3.29.0',
];
const awsLegacy = [...awsGamma, ...awsAfterGamma];
const awsNode = [
  '3.35.0',
  '3.36.0',
  '3.37.0',
  '3.46.0',
  ...patches('3.47', 0, 2),
  '3.49.0',
  '3.52.0',
  '3.55.0',
  '3.168.0',
  '3.170.0',
  '3.183.0',
  '3.186.0',
  '3.188.0',
  '3.201.0',
  '3.208.0',
];
const awsShared = ['3.292.0', '3.295.0', '3.303.0', '3.310.0', '3.374.0'];
const smithyEarly = [...patches('1.0', 0, 2), '1.1.0', '2.0.0', '2.0.1', '2.1.0', '2.1.1'];
const smithyString = ['2.2.0', '2.3.0', '3.0.0', '4.0.0', '4.1.0', '4.2.0'];
const smithySerde = [...patches('4.3', 0, 7), ...patches('4.4', 0, 16), ...patches('4.5', 0, 2)];
const atobVersions = ['2.0.0', '2.0.2', '2.0.3', ...patches('2.1', 0, 2)];

// The SDK moved its CommonJS and ESM builds twice. Match the original
// module format even when the same importer uses both in one build.
function encoding(
  name: string,
  versions: string[],
  implementation: string,
  layout: 'build' | 'dist/' | 'dist-' = 'dist-',
): RuleGroup[] {
  const common = {
    name,
    versions,
    strategy: 'adapter',
    needsBuffer: false,
    reason:
      name === '@smithy/uuid'
        ? 'Use Web Crypto for UUID v4 without loading the Node SDK helpers.'
        : 'Adapt the SDK encoding helpers to Worker byte arrays without importing Node buffer.',
  } as const;
  const target = 'adapters/encoding/' + implementation;
  if (layout === 'build')
    return [{ ...common, entry: 'build/index.js', replacement: target + '.cjs' }];
  return [
    { ...common, entry: layout + 'cjs/index.js', replacement: target + '.cjs' },
    {
      ...common,
      versions: versions.filter((v) => !awsCjsOnly.includes(v)),
      entry: layout + 'es/index.js',
      replacement: target + '.js',
    },
  ];
}

export const ruleGroups: readonly RuleGroup[] = [
  ...serverEntries,
  ...commonjs(
    '@node-rs/argon2',
    ['2.2.2'],
    'argon2',
    'Use the JavaScript Argon2 implementation with native random bytes and constant-time comparison.',
    ['index.js', 'browser.js'],
  ).map((rule) => ({ ...rule, needsBuffer: true })),
  ...commonjs(
    'zlib-sync',
    ['0.1.10'],
    'codecs/zlib-sync',
    'Inflate zlib data synchronously with pako.',
  ),
  ...commonjs(
    '@node-rs/xxhash',
    ['1.7.8'],
    'xxhash',
    'Use JavaScript XXH32, XXH64 and XXH3 without a native or WASI binding.',
    ['index.js', 'browser.js'],
  ).map((rule) => ({ ...rule, replacement: 'adapters/xxhash.js' })),
  ...commonjs(
    'libsql',
    ['0.3.19', '0.5.29'],
    'sqlite/libsql',
    'Run local SQL with the portable SQLite engine. Replication and encryption are unavailable.',
  ),
  ...commonjs(
    'better-sqlite3',
    ['12.11.1', '13.2.0'],
    'sqlite/better',
    'Run SQLite in memory or with request-scoped temporary files under /tmp. Persistent files are unavailable.',
    ['lib/index.js'],
  ).map((rule) => ({
    ...rule,
    unverifiedReason: 'This SQLite driver loads a native Node.js addon.',
  })),
  ...commonjs(
    'sharp',
    ['0.35.6'],
    'image/sharp',
    'Process PNG, JPEG, static WebP and raw pixels with JavaScript and linked libwebp Wasm.',
    ['dist/index.cjs', 'dist/index.mjs'],
  ).map((rule) => ({
    ...rule,
    needsBuffer: true,
    unverifiedReason: 'Native sharp requires libvips. Review a Workers-specific image adapter.',
  })),
  ...commonjs(
    'sql.js',
    ['1.17.0'],
    'sqlite/sql',
    'Use the matching JavaScript SQLite build without fetching Wasm at runtime.',
    ['dist/sql-wasm.js', 'dist/sql-wasm-browser.js'],
  ),
  ...commonjs(
    'safe-buffer',
    ['5.0.0', '5.0.1', ...patches('5.1', 0, 2), '5.2.0', '5.2.1'],
    'safe-buffer',
    'Provide the modern Buffer API without importing Node buffer.',
  ),
  ...commonjs(
    'safe-buffer',
    ['5.0.0', '5.0.1'],
    'safe-buffer',
    'The original browser entry requires the Node buffer module directly.',
    ['browser.js'],
  ),
  ...commonjs('buffer-crc32', patches('0.2', 11, 13), 'buffer-crc32', bufferCrcReason),
  // Both JS entries of these published RCs are identical to 1.0.0.
  ...dual(
    'buffer-crc32',
    [1, 2, 3, 4, 5, 7, 8, 9].map((rc) => '1.0.0-RC' + rc).concat('1.0.0'),
    'buffer-crc32',
    bufferCrcReason,
  ),
  ...commonjs(
    '@mongodb-js/zstd',
    ['1.0.0', '1.1.0', ...patches('1.2', 0, 2)],
    'mongodb-zstd',
    zstdReason,
  ),
  ...commonjs(
    '@mongodb-js/zstd',
    [
      ...patches('2.0.0-alpha', 0, 3),
      '2.0.0',
      '2.0.1',
      '3.0.0-alpha',
      '7.0.0',
      '7.0.1',
      '8.0.0-alpha',
      '8.0.0',
    ],
    'mongodb-zstd',
    zstdReason,
    ['lib/index.js'],
  ),
  ...commonjs(
    'buffer-from',
    ['1.0.0', ...patches('1.1', 0, 2)],
    'buffer-from',
    'Copy the selected bytes or encode a string without requiring a global Buffer.',
  ),
  ...commonjs(
    'atob',
    atobVersions,
    'atob',
    'Keep the Node binary string decoder without a global Buffer.',
    ['node-atob.js'],
  ),
  ...commonjs(
    'atob',
    atobVersions,
    'atob-browser',
    'Use the Worker Base64 decoder without referencing window.',
    ['browser-atob.js'],
  ),
  ...commonjs(
    'btoa',
    ['1.1.1', '1.1.2', '1.2.1'],
    'btoa',
    'Encode binary strings and Buffers without a global Buffer.',
  ),
  ...commonjs('base64url', ['2.0.0', '3.0.0', '3.0.1'], 'base64url', urlReason),
  ...commonjs(
    'base64-url',
    ['2.0.0', '2.0.1', '2.1.0', ...patches('2.2', 0, 2), '2.3.2', '2.3.3'],
    'base64-url-legacy',
    urlReason,
  ),
  ...dual('base64-url', ['3.0.0', '3.0.1'], 'encoding/base64-url', urlReason),
  {
    ...fast,
    name: 'fast-crc32c',
    versions: ['0.1.0'],
    entry: 'index.js',
    replacement: 'crc32c.js',
  },
  { ...fast, name: 'fast-crc32c', versions: ['0.1.2'], replacement: 'crc32c.js' },
  {
    ...fast,
    name: 'fast-crc32c',
    versions: [...patches('0.1', 3, 5), ...patches('1.0', 0, 4), '1.0.7', '2.0.0'],
  },
  {
    ...fast,
    name: '@chainsafe/fast-crc32c',
    versions: ['3.0.0', '4.0.0', '4.1.0', '4.1.1', '4.2.0'],
  },
  { ...fast, name: '@owncoral/fast-crc32c', versions: ['2.0.0'] },
  {
    ...mask,
    name: 'bufferutil',
    versions: ['1.0.0', '1.0.1', '1.1.0', '1.2.0', '1.2.1', '1.3.0', '2.0.0', '2.0.1'],
    needsBuffer: true,
  },
  {
    ...mask,
    name: 'bufferutil',
    versions: [
      ...patches('3.0', 0, 5),
      '3.0.3-napi',
      ...patches('4.0', 0, 9),
      '4.1.0',
      '4.2.0',
      '4.3.0',
    ],
  },
  { ...mask, name: '@audc/bufferutil', versions: ['4.1.0-ac.1', '4.1.0-ac.2'] },
  {
    name: 'utf-8-validate',
    versions: ['1.0.0', '1.0.1', '1.1.0', ...patches('1.2', 0, 2)],
    entry: 'index.js',
    strategy: 'adapter',
    replacement: 'adapters/utf8.cjs',
    needsBuffer: false,
    reason:
      'Provide Validation.isValidUTF8 with a fatal UTF-8 decoder. The 1.x JS stub accepts every input.',
  },
  { ...validate, versions: ['2.0.0', ...patches('3.0', 0, 4)], needsBuffer: true },
  {
    ...validate,
    versions: [
      ...patches('4.0', 0, 2),
      '4.0.0-napi',
      ...patches('5.0', 0, 10),
      ...patches('6.0', 0, 6),
      '6.1.0',
      '6.2.0',
    ],
    needsBuffer: false,
  },
  { ...crc, versions: ['1.0.0', '1.0.1'], replacement: 'browser.js' },
  { ...crc, versions: patches('1.0', 2, 5), replacement: 'fallback.js' },
  {
    name: 'crc32-universal',
    versions: ['1.0.1'],
    entry: 'index.js',
    strategy: 'bundled',
    replacement: 'crc32.js',
    needsBuffer: false,
    reason: 'Use the JS CRC-32 implementation for all input sizes without node-gyp-build.',
  },
  {
    name: 'crc-native',
    versions: [...patches('1.0', 0, 11), ...patches('1.1', 0, 9)],
    entry: 'index.js',
    strategy: 'package',
    replacement: 'crc-universal/fallback.js',
    needsBuffer: false,
    reason: 'Use the compatible crc32 export from crc-universal without loading a native addon.',
  },
  {
    ...nodeRs,
    versions: [
      '0.1.1',
      '0.1.2',
      ...patches('0.1', 4, 8),
      '0.2.0',
      ...patches('0.3', 0, 3),
      '0.4.0',
      '0.4.1',
      '0.5.0',
      '0.5.1',
      '1.0.0',
      ...patches('1.1', 0, 2),
      ...patches('1.2', 0, 2),
      '1.3.0',
      '1.3.1',
      ...patches('1.4', 0, 3),
      '1.5.0',
      '1.5.1',
      '1.6.0',
      '1.6.1',
      '1.7.0',
      '1.7.2',
      '1.8.0',
      '1.8.1',
      '1.9.0',
      ...nodeRsBrowser,
    ],
    entry: 'index.js',
    replacement: 'adapters/crc.cjs',
  },
  {
    ...nodeRs,
    versions: nodeRsBrowser,
    entry: 'browser.js',
    replacement: 'adapters/crc-browser.js',
  },
  { ...progressive, versions: ['1.0.0'], replacement: 'adapters/sse4/1.0.cjs' },
  { ...progressive, versions: patches('1.1', 0, 3), replacement: 'adapters/sse4/1.1.cjs' },
  { ...progressive, versions: ['2.0.0'], replacement: 'adapters/sse4/2.0.cjs' },
  { ...progressive, versions: ['2.1.0', '2.1.2'], replacement: 'adapters/sse4/2.1.cjs' },
  { ...progressive, versions: ['3.0.1'], replacement: 'adapters/sse4/3.0.1.cjs' },
  {
    ...progressive,
    versions: [
      '3.0.0',
      ...patches('3.1', 0, 2),
      '3.2.0',
      '3.3.0',
      '3.4.0',
      '4.0.0',
      '4.0.1',
      '4.1.0',
      '4.1.1',
      '5.0.0',
      '5.1.0',
      '5.1.1',
      '5.2.0',
      '5.3.0',
      '5.4.0',
    ],
    replacement: 'adapters/sse4/progressive.cjs',
  },
  {
    name: 'sse4_crc32',
    versions: ['6.0.0', '6.0.1', '7.0.0'],
    entry: 'index.js',
    strategy: 'adapter',
    replacement: crcStream.native,
    needsBuffer: false,
    needsStream: true,
    reason: 'Provide CRC-32C calculation and fromStream with crc-32 and a Node writable stream.',
  },
  {
    name: 'keccak',
    versions: [
      '1.0.0',
      '1.0.2',
      '1.1.0',
      '1.2.0',
      '1.3.0',
      '1.4.0',
      '2.0.0',
      '2.1.0',
      ...patches('3.0', 0, 4),
    ],
    entry: 'index.js',
    strategy: 'bundled',
    replacement: 'js.js',
    needsBuffer: true,
    reason: 'Use the bundled JS Keccak implementation without loading the native bindings.',
  },
  ...bigint('bigint-buffer', ['0.1.0'], true, 'build/src'),
  ...commonjs(
    'bigint-buffer',
    ['0.1.1'],
    'bigint-legacy',
    'Use the published legacy BigInt API without loading native bindings.',
    ['build/src/index.js'],
  ),
  ...bigint('bigint-buffer', patches('0.1', 2, 5), true),
  ...bigint('bigint-buffer', ['1.0.1', ...patches('1.1', 0, 2), '1.1.5']),
  ...bigint('@trufflesuite/bigint-buffer', patches('1.1', 6, 10)),
  { ...bigint2, entry: 'dist/node.cjs.js', replacement: 'adapters/bigint2.cjs' },
  { ...bigint2, entry: 'dist/node.esm.mjs', replacement: 'adapters/bigint2.js' },
  { ...bigint2, entry: 'dist/browser.esm.mjs', replacement: 'adapters/bigint2.js' },
  { ...csprng, entry: 'node/index.js', replacement: 'adapters/csprng.cjs' },
  { ...csprng, entry: 'node/index.mjs', replacement: 'adapters/csprng.js' },
  ...ulid('ulid', patches('3.0', 0, 2)),
  ...ulid('ulidx', ['2.0.0', '2.1.0', '2.2.0', '2.2.1', '2.3.0', '2.4.0', '2.4.1']),
  ...['cjs', 'mjs'].map((format) => ({
    name: 'uncrypto',
    versions: ['0.1.2', '0.1.3'],
    entry: 'dist/crypto.node.' + format,
    strategy: 'bundled' as const,
    replacement: 'dist/crypto.web.' + format,
    needsBuffer: false,
    reason: 'Select the bundled Web Crypto exports when the resolver uses Node conditions.',
  })),
  ...commonjs('randombytes', ['1.0.0'], 'random/bytes', randomBytesReason, [
    'index.js',
    'randomBytes.js',
  ]),
  ...commonjs(
    'randombytes',
    [...patches('2.0', 0, 6), '2.1.0'],
    'random/bytes',
    randomBytesReason,
    ['index.js', 'browser.js'],
  ),
  ...commonjs(
    'randomfill',
    patches('1.0', 0, 4),
    'random/fill',
    'Fill the requested range of the caller’s buffer with Web Crypto.',
    ['index.js', 'browser.js'],
  ),
  ...commonjs(
    'random-bytes',
    ['1.0.0'],
    'random/random-bytes',
    'Provide the Promise, callback and synchronous Buffer APIs using Web Crypto.',
  ),
  ...commonjs(
    'uid-safe',
    ['2.0.0', ...patches('2.1', 0, 5)],
    'random/uid-safe',
    'Generate unpadded Base64url IDs without Node crypto or global.Promise.',
  ),
  ...commonjs(
    'secure-random',
    ['1.0.0', ...patches('1.1', 0, 2)],
    'random/secure-random',
    'Return random arrays, typed arrays or Buffers without window or Node crypto.',
    ['lib/secure-random.js'],
  ),
  {
    ...randomValues,
    versions: ['1.0.0', '1.0.1', '1.1.0', '1.1.1'],
    replacement: 'adapters/get-random-values-legacy.cjs',
  },
  {
    ...randomValues,
    versions: [
      ...patches('1.2', 0, 2),
      '2.0.0',
      '2.1.0',
      '3.0.0',
      '4.0.0',
      ...patches('4.1', 0, 2),
      '5.0.0',
      '5.0.1',
    ],
    replacement: 'adapters/get-random-values.cjs',
  },
  { ...nanoidLegacy, versions: ['0.1.0', '0.1.1'], replacement: 'adapters/nanoid/0.1.cjs' },
  { ...nanoidLegacy, versions: patches('0.2', 0, 2), replacement: 'adapters/nanoid/0.2.cjs' },
  {
    ...nanoidLegacy,
    versions: [...patches('1.0', 0, 4), ...nanoid1Browser],
    replacement: 'adapters/nanoid/1.cjs',
  },
  { ...nanoidLegacy, versions: nanoid2, replacement: 'adapters/nanoid/2.cjs' },
  // Browser mappings can reach the same legacy API through a file that
  // assumes self or process.env exists even on a non-Node target.
  {
    ...nanoidLegacy,
    versions: nanoid1Browser,
    entry: 'index.browser.js',
    replacement: 'adapters/nanoid/1.cjs',
  },
  {
    ...nanoidLegacy,
    versions: nanoid2,
    entry: 'index.browser.js',
    replacement: 'adapters/nanoid/2.cjs',
  },
  // Keep the original entry's customRandom rounding. The production
  // browser build is a match for browser entries only.
  ...nanoidAdapter(nanoid3Original, ['index.js'], '3.0.js'),
  ...nanoidAdapter(nanoid3Original, ['index.cjs'], '3.0.cjs'),
  ...nanoidAdapter([...nanoid3Early, ...nanoid3Production], ['index.js'], '3.1.node.js'),
  ...nanoidAdapter([...nanoid3Original, ...nanoid3Early], ['index.browser.js'], '3.1.js'),
  ...nanoidAdapter([...nanoid3Early, ...nanoid3Production], ['index.cjs'], '3.1.node.cjs'),
  ...nanoidAdapter(nanoid3BrowserCjs, ['index.browser.cjs'], '3.1.cjs'),
  // Two otherwise similar releases only published CommonJS .js entries.
  ...nanoidAdapter(['3.1.19', '3.1.27'], ['index.js'], '3.1.node.cjs'),
  ...nanoidAdapter(['3.1.19', '3.1.27'], ['index.browser.js'], '3.1.cjs'),
  ...nanoidAdapter(nanoid3NewAlphabet, ['index.js'], '3.2.node.js'),
  ...nanoidAdapter(nanoid3NewAlphabet, ['index.cjs'], '3.2.node.cjs'),
  ...nanoidAdapter(nanoid3NewAlphabet, ['index.browser.cjs'], '3.2.cjs'),
  // Until 5.1.8, the Node and browser entries round integral batch sizes differently.
  ...nanoidAdapter(
    [
      '3.3.0',
      ...nanoidDual,
      '3.3.5',
      ...patches('4.0', 0, 2),
      ...patches('5.0', 0, 9),
      ...patches('5.1', 0, 7),
    ],
    ['index.js'],
    '3.3.node.js',
  ),
  ...nanoidAdapter(['3.3.0', ...nanoidDual], ['index.cjs'], '3.3.node.cjs'),
  ...nanoidAdapter(['3.3.0'], ['index.browser.cjs'], '3.3.cjs'),
  // 3.3.5 shipped its CommonJS browser entry with a .js extension.
  ...nanoidAdapter(['3.3.5'], ['index.browser.js'], '3.3.cjs'),
  {
    ...nanoid,
    versions: [...nanoid3Production, ...nanoid3NewAlphabet, '3.3.0'],
    entry: 'index.browser.js',
    replacement: 'index.prod.js',
  },
  {
    ...nanoid,
    versions: [...patches('5.1', 8, 16), ...patches('6.0', 0, 2)],
    entry: 'index.js',
    replacement: 'index.browser.js',
  },
  { ...uuidCallable, versions: ['1.4.0', '1.4.1'], replacement: 'adapters/uuid/1.cjs' },
  { ...uuidCallable, versions: ['1.4.2'], replacement: 'adapters/uuid/1.4.2.cjs' },
  { ...uuidCallable, versions: patches('2.0', 0, 3), replacement: 'adapters/uuid/2.cjs' },
  { ...uuidCallable, versions: ['3.0.0'], replacement: 'adapters/uuid/3.cjs' },
  {
    ...uuidCallable,
    versions: ['3.0.1', '3.1.0', '3.2.0', '3.2.1', '3.3.0', '3.3.2', '3.3.3', '3.4.0'],
    entry: 'index.js',
    replacement: 'adapters/uuid/3.cjs',
  },
  {
    ...uuid,
    versions: [...uuid7, ...uuid8],
    entry: 'dist/index.js',
    replacement: 'dist/umd/uuid.min.js',
  },
  {
    ...uuid,
    versions: uuid9And10,
    entry: 'dist/index.js',
    replacement: 'dist/commonjs-browser/index.js',
  },
  {
    ...uuid,
    versions: ['7.0.1', '7.0.2-beta.0', '7.0.2', '7.0.3', ...uuid8, ...uuid9And10],
    entry: 'dist/esm-node/index.js',
    replacement: 'dist/esm-browser/index.js',
  },
  {
    ...uuid,
    versions: [...uuid8, ...uuid9And10, '11.0.0-0', '11.0.0', '11.0.1'],
    entry: 'wrapper.mjs',
    replacement: 'dist/esm-browser/index.js',
  },
  {
    ...uuid,
    versions: uuid11,
    entry: 'dist/cjs/index.js',
    replacement: 'dist/cjs-browser/index.js',
  },
  {
    ...uuid,
    versions: uuid11,
    entry: 'dist/esm/index.js',
    replacement: 'dist/esm-browser/index.js',
  },
  {
    ...uuid,
    versions: ['12.0.0', '12.0.1'],
    entry: 'dist/index.js',
    replacement: 'dist-browser/index.js',
  },
  {
    ...uuid,
    versions: [...patches('13.0', 0, 2), ...patches('14.0', 0, 3)],
    entry: 'dist-node/index.js',
    replacement: 'dist/index.js',
  },
  // Unlike the other two encoding packages, this one skipped preview.4.
  ...encoding(
    '@aws-sdk/util-buffer-from',
    awsPreview.filter((v) => v !== '0.1.0-preview.4'),
    'buffer-from-legacy',
    'build',
  ),
  ...encoding('@aws-sdk/util-buffer-from', awsGamma, 'buffer-from-legacy', 'dist/'),
  ...encoding(
    '@aws-sdk/util-buffer-from',
    [...awsAfterGamma, '3.32.0', '3.34.0'],
    'buffer-from',
    'dist/',
  ),
  ...encoding('@aws-sdk/util-buffer-from', [...awsNode, ...awsShared], 'buffer-from'),
  ...encoding(
    '@smithy/util-buffer-from',
    [
      ...patches('1.0', 0, 2),
      '1.1.0',
      '2.0.0',
      '2.1.0',
      '2.1.1',
      '2.2.0',
      '3.0.0',
      '4.0.0',
      '4.1.0',
      ...patches('4.2', 0, 2),
      ...smithySerde,
    ],
    'buffer-from',
  ),
  ...encoding(
    '@smithy/uuid',
    [
      '1.0.0',
      ...patches('1.1', 0, 2),
      ...patches('1.2', 0, 7),
      ...patches('1.3', 0, 16),
      ...patches('1.4', 0, 2),
    ],
    'uuid',
  ),
  ...encoding('@aws-sdk/util-utf8-node', awsPreview, 'utf8', 'build'),
  ...encoding('@aws-sdk/util-utf8-node', [...awsLegacy, '3.32.0', '3.34.0'], 'utf8', 'dist/'),
  ...encoding('@aws-sdk/util-utf8-node', [...awsNode, '3.109.0', '3.199.0', '3.259.0'], 'utf8'),
  ...encoding('@aws-sdk/util-base64-node', awsPreview, 'base64-legacy', 'build'),
  ...encoding('@aws-sdk/util-base64-node', awsLegacy, 'base64-legacy', 'dist/'),
  ...encoding('@aws-sdk/util-base64-node', ['3.32.0', '3.34.0'], 'base64', 'dist/'),
  ...encoding('@aws-sdk/util-base64-node', [...awsNode, '3.209.0'], 'base64'),
  ...encoding('@aws-sdk/util-utf8', ['3.215.0', '3.254.0', ...awsShared], 'utf8-array'),
  ...encoding('@aws-sdk/util-base64', ['3.202.0', '3.208.0', ...awsShared], 'base64'),
  ...encoding('@smithy/util-utf8', [...smithyEarly, '2.0.2'], 'utf8-array'),
  ...encoding('@smithy/util-base64', smithyEarly, 'base64'),
  ...encoding('@smithy/util-utf8', [...smithyString, '4.2.1', '4.2.2'], 'utf8-string'),
  ...encoding('@smithy/util-utf8', smithySerde, 'utf8-serde').map((rule) => ({
    ...rule,
    variant: {
      dependency: '@smithy/core',
      versions: [...patches('3.24', 0, 7), '3.25.0', '3.25.1', '3.26.0'],
      replacement: rule.replacement.replace('utf8-serde.', 'utf8-serde-view.'),
    },
  })),
  ...encoding(
    '@smithy/util-base64',
    [
      ...smithyString,
      '2.2.1',
      ...patches('4.3', 0, 2),
      ...patches('4.4', 0, 7),
      ...patches('4.5', 0, 16),
      ...patches('4.6', 0, 2),
    ],
    'base64-string',
  ),
];

// Retain the public registry's one-row-per-version-and-entry format.
type Rule = Readonly<Omit<RuleGroup, 'versions'> & { version: string }>;
export const rules: readonly Rule[] = ruleGroups.flatMap(({ versions, ...rule }) =>
  versions.map((version) => ({ ...rule, version })),
);
