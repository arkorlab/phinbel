import { adapterRequest } from './package-assets.js';

const tasks: [string, string, string | string[], string, string?][] = [
  ['async-worker', '2.0.2', 'dist/index.js', 'exports.default = default_1;', 'local.AsyncWorker'],
  ['bree', '9.2.9', 'src/index.js', 'module.exports = Bree;'],
  [
    'bthreads',
    '0.5.1',
    ['lib/browser/index.js', 'lib/bthreads.js'],
    "module.exports = require('./",
    'ports.bthreads',
  ],
  ['jest-worker', '30.5.1', 'build/index.js', 'exports.Worker = Worker;', 'bridge.jest'],
  [
    'node-worker-threads-pool',
    '1.5.1',
    'dist/index.js',
    'exports.StaticPool = exports.isTimeoutError',
    'local.threadPool',
  ],
  ['paralleljs', '1.1.0', 'lib/parallel.js', 'Parallel.prototype._spawnWorker = function'],
  ['piscina', '5.4.0', 'dist/main.js', 'module.exports = index_1.default;', 'pool.Piscina'],
  ['poolifier', '6.1.2', ['lib/index.cjs', 'lib/index.mjs'], 'FixedThreadPool', 'pool.poolifier'],
  ['thread-stream', '4.2.1', 'index.js', 'module.exports = ThreadStream', 'stream.ThreadStream'],
  [
    'threads',
    '1.7.0',
    'dist/index.js',
    '__exportStar(require("./master/index"), exports);',
    'bridge.threads',
  ],
  ['tinypool', '2.2.0', 'dist/index.js', 'var Tinypool = class extends EventEmitterAsyncResource'],
  ['worker-farm', '1.7.0', 'lib/index.js', 'module.exports.end = end', 'bridge.farm'],
  ['worker-threads-pool', '2.0.0', 'index.js', "const {Worker} = require('worker_threads')"],
  [
    'workerpool',
    '10.0.3',
    ['dist/workerpool.js', 'src/index.js'],
    'exports.pool = pool',
    'local.workerpool',
  ],
];

export const taskRules = tasks.map(([name, version, files, guard, adapter]) => ({
  name,
  versions: [version],
  entries: typeof files === 'string' ? [files] : files,
  guard,
  adapter,
  needsNode: true,
  reason:
    'Schedule trusted tasks cooperatively within one request. This does not provide CPU parallelism or thread isolation.',
}));

export function taskSource(rule: (typeof taskRules)[number], file: string, code: string) {
  if (!code.includes(rule.guard)) return code;
  const path = (id: string) => adapterRequest(file, 'tasks/' + id + '.js');
  switch (rule.name) {
    case 'paralleljs':
      if (code.includes('const _supports = false;')) return code;
      // The upstream implementation already has a single-threaded path.
      return code
        .replace(/const isNode = .+;/, 'const isNode = false;')
        .replace(/const Worker = .+;/, 'const Worker = undefined;')
        .replace(/const _supports = .+;/, 'const _supports = false;')
        .replace('wrk.terminate();', 'if(wrk)wrk.terminate();');
    case 'bree':
      return code.replace("require('node:worker_threads')", () => 'require(' + path('ports') + ')');
    case 'worker-threads-pool':
      return code.replace("require('worker_threads')", () => 'require(' + path('ports') + ')');
    case 'tinypool':
      return 'export {Tinypool, Tinypool as default} from ' + path('pool') + ';';
    case 'poolifier':
      if (file.endsWith('.mjs'))
        return 'export {FixedThreadPool,DynamicThreadPool,ThreadWorker} from ' + path('pool') + ';';
  }
  const [module, name] = rule.adapter!.split('.');
  return 'module.exports = require(' + path(module) + ').' + name + ';';
}
