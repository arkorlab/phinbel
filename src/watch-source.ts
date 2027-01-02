import { adapterRequest } from './package-assets.js';

const files: [string, string, ...string[]][] = [
  ['chokidar', '6.0.1', 'backend.js'],
  ['gaze', '1.1.3', 'lib/gaze.js'],
  ['hound', '1.0.5', 'hound.js'],
  ['node-watch', '0.7.4', 'lib/has-native-recursive.js', 'lib/watch.js'],
  ['sane', '5.0.1', 'src/node_watcher.js', 'src/poll_watcher.js'],
  ['tail', '2.2.6', 'lib/tail.js'],
  ['tail-file', '1.4.16', 'tail.js'],
  ['tail-stream', '0.3.4', 'index.js'],
  ['watch', '1.0.2', 'main.js'],
  ['watcher', '2.3.1', 'dist/watcher.js'],
  [
    'watchpack',
    '2.8.1',
    'lib/watchEventSource.js',
    'lib/DirectoryWatcher.js',
    'lib/getWatcherManager.js',
  ],
  ['@parcel/watcher', '2.6.0', 'index.js'],
  ['nsfw', '3.7.0', 'js/dist/native-binding.js'],
];
export const watchRules = files.map(([name, version, ...entries]) => ({
  name,
  versions: [version],
  entries,
  needsNode: true,
  reason:
    'Poll the Worker filesystem for changes during the current request. Close watchers before returning.',
}));

export function watchSource(name: string, file: string, code: string) {
  if (name === '@parcel/watcher') {
    const start = code.indexOf('let name = '),
      end = code.indexOf('const wrapper = createWrapper(binding);');
    if (start < 0 || end < start) return code;
    return (
      code.slice(0, start) +
      'const binding=require(' +
      adapterRequest(file, 'watch/parcel.js') +
      ');\n' +
      code.slice(end)
    );
  }
  if (name === 'nsfw') {
    return code.includes('function loadDefaultBinding(')
      ? 'module.exports=require(' + adapterRequest(file, 'watch/nsfw.js') + ');'
      : code;
  }
  if (name === 'watchpack' && code.includes('const watcherManager = watcherManagers.get(options);'))
    return code.replace(
      /module\.exports = \(options\) => \{[^]*?(?=module\.exports\.WatcherManager =)/,
      'module.exports = options => new WatcherManager(options);\n',
    );
  if (name === 'watchpack' && code.includes('const mtime = +stats.mtime || +stats.ctime || 1;'))
    return code.replace(
      'const mtime = +stats.mtime || +stats.ctime || 1;',
      'const mtime = +stats.mtime || +stats.ctime || (initial || scan ? 1 : Date.now());',
    );
  if (!/require\((['"])fs\1\)|from 'node:fs'/.test(code)) return code;
  const path = adapterRequest(file, 'watch/fs.js');
  code = code
    .replace(/require\((['"])fs\1\)/, () => 'require(' + path + ').default')
    .replace("from 'node:fs'", () => 'from ' + path);
  if (name === 'watch') {
    return code
      .replace('var watchedFiles = Object.create(null);', '')
      .replaceAll('watchedFiles[root]', 'fs.watchedTrees()[root]');
  }
  if (name === 'watchpack') {
    // Worker handles are cheap and request-specific. Never coalesce
    // subscriptions across otherwise unrelated /tmp files by pathname.
    return code.replace(
      /module\.exports\.watch = \(filePath, persistent = true\) => \{[^]*?(?=module\.exports\.watcherLimit =)/,
      'module.exports.watch=(filePath,persistent=true)=>fs.watch(filePath,{persistent});\n',
    );
  }
  if (name === 'chokidar') {
    // Chokidar normally multiplexes handles by absolute path. In workerd
    // two requests can have different files at the same path. Keep the
    // registry keyed by a private object and expose ordinary path strings
    // in subscription and trigger payloads.
    code = code
      .replace('const FsWatchInstances = new Map();', 'const FsWatchInstances = new WeakMap();')
      .replace(
        'const RecursiveWatchInstances = new Map();',
        'const RecursiveWatchInstances = new WeakMap();',
      )
      .replace('const resourceKey = fullPath;', 'const resourceKey = {path:fullPath};')
      .replace(
        'const resourceKey = sp.resolve(path);',
        'const resourceKey = {path:sp.resolve(path)};',
      )
      .replace('resource: cont.resource,', 'resource: cont.resource.path,')
      .replace('resource: resource.resource,', 'resource: resource.resource.path,')
      .replace('resource: resourceKey,', 'resource: resourceKey.path,')
      .replace(
        'let resources = PollingInstances.get(resourceKey);',
        'const PollingInstances=new Map();let resources;',
      );
  }
  if (name === 'tail-stream') code = code.replace('module.exports = ts = {', 'module.exports = {');
  if (name === 'hound') {
    // A Worker does not get a new module graph on every request.
    code = code
      .replace(
        '  this.options = options || {}',
        '  this.options = options || {}\n  this.watchers = Object.create(null)',
      )
      .replace('Hound.prototype.watchers = []', '')
      .replace(
        'lastChange === null || stats.mtime.getTime() > lastChange',
        'stats.mtimeMs === 0 || lastChange === null || stats.mtime.getTime() > lastChange',
      );
  }
  return code;
}
