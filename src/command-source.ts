import { adapterRequest } from './package-assets.js';

// Leave node:child_process itself external. Only these releases opt into
// the in-process command vocabulary; never redirect a user's own import.
const files: [string, string | string[], ...string[]][] = [
  ['shelljs', '0.8.5', 'shell.js', 'src/exec.js'],
  ['shelljs', '0.10.0', 'src/exec.js'],
  ['cross-spawn', '8.0.0', 'src/index.js'],
  ['cross-spawn', ['4.0.2', '5.1.0', '7.1.2'], 'index.js'],
  ['child-process-promise', '2.2.1', 'lib/index.js', 'lib-es5/index.js'],
  ['@actions/exec', '3.0.0', 'lib/toolrunner.js'],
  ['@npmcli/promise-spawn', '10.0.2', 'lib/index.js'],
  [
    'concurrently',
    '10.1.0',
    'dist/lib/spawn.js',
    'dist/lib/command.js',
    'dist/lib/completion-listener.js',
    'dist/lib/flow-control/input-handler.js',
    'dist/lib/flow-control/log-timings.js',
    'dist/lib/flow-control/restart-process.js',
    'dist/lib/flow-control/teardown.js',
    'dist/lib/logger.js',
    'dist/lib/output-writer.js',
  ],
  ['@npmcli/run-script', '11.0.1', 'lib/set-path.js', 'lib/make-spawn-args.js'],
  [
    'execa',
    '10.2.1',
    'lib/methods/main-async.js',
    'lib/methods/main-sync.js',
    'lib/methods/template.js',
    'lib/return/early-error.js',
  ],
  ['exec-sh', '0.4.0', 'lib/exec-sh.js'],
  ['nano-spawn', '3.0.0', 'source/spawn.js'],
  ['node-cmd', '6.0.1', 'cmd.js'],
  ['promise-spawn', '0.0.1', 'lib/spawn.js'],
  ['tinyexec', '1.6.0', 'dist/main.mjs'],
  ['tinysh', '1.0.0', 'index.js'],
  ['which', '7.0.0', 'lib/index.js'],
  ['zx', '8.8.5', 'build/core.cjs', 'build/vendor-core.cjs'],
];
export const commandRules = files.map(([name, version, ...entries]) => ({
  name,
  versions: typeof version === 'string' ? [version] : version,
  entries,
  needsNode: true,
  reason:
    name === 'which'
      ? 'Resolve node to a virtual command identifier understood by the portable wrappers. No OS executable exists.'
      : 'Run trusted Node-compatible commands in this request. Only synchronous local JS and a subset of flags are supported. No OS processes, shell expansion or isolation.',
}));

export function commandSource(name: string, entry: string, file: string, code: string) {
  const request = adapterRequest(file, 'commands/process.js');
  const paths = adapterRequest(file, 'commands/paths.js');
  if (name === '@npmcli/run-script' && entry === 'lib/make-spawn-args.js')
    return code
      .replace("require.resolve('node-gyp/bin/node-gyp.js')", 'undefined')
      .replace(
        '  npm_config_node_gyp: npmConfigNodeGyp,',
        '  ...(npmConfigNodeGyp?{npm_config_node_gyp:npmConfigNodeGyp}:{}),',
      );
  if (name === '@npmcli/run-script')
    return code
      .replace("const nodeGypPath = resolve(__dirname, '../lib/node-gyp-bin')", '')
      .replace('pathArr.push(nodeGypPath, PATH)', 'pathArr.push(PATH)');
  if (name === 'concurrently' && entry !== 'dist/lib/spawn.js')
    return code.replace("import Rx from 'rxjs';", "import * as Rx from 'rxjs';");
  if (name === '@npmcli/promise-spawn')
    code = code.replace(
      'resolved = resolveShell(command)',
      "resolved = command === 'sh'||command === '/bin/sh'?command:resolveShell(command)",
    );
  if (name === 'zx' && entry === 'build/core.cjs')
    code = code.replace(
      '  useBash();\n  if',
      '  $.quote=import_node_child_process.default.quote;\n  if',
    );
  if (name === 'shelljs') {
    if (entry === 'shell.js') {
      const commands =
        'cat cd chmod cp dirs echo exec find grep head ln ls mkdir mv pwd rm sed set sort tail tempdir test to toEnd touch uniq which';
      return code.replace(
        /require\('\.\/commands'\)\.forEach\(function \(command\) \{\s*require\('\.\/src\/' \+ command\);\s*\}\);/,
        commands
          .split(' ')
          .map((cmd) => 'require("./src/' + cmd + '");')
          .join('\n'),
      );
    }
    const start = code.indexOf('function execSync(cmd, opts, pipe) {');
    const end = code.indexOf('function execAsync(cmd, opts, pipe, callback) {');
    if (start < 0 || end < 0 || !code.includes("require('child_process')")) return code;
    // Do not run the native exec-child helper, which would also write a
    // copy of the environment and command to a temporary JSON file.
    code =
      code.slice(0, start) +
      'function execSync(cmd,opts,pipe){' +
      'const r=child.spawnSync(cmd,[],{encoding:"utf8",...opts,shell:true,input:pipe});' +
      'const status=r.status??127,stderr=r.stderr??String(r.error),stdout=r.stdout??"";' +
      'if(!opts.silent){if(stdout)process.stdout.write(stdout);if(stderr)process.stderr.write(stderr);}' +
      'if(status!==0)common.error(stderr,status,{continue:true,silent:true,fatal:opts.fatal});' +
      'return common.ShellString(stdout,stderr,status);}\n' +
      code.slice(end);
  }
  if (name === 'which') {
    if (code.includes('const phinbelCommand=')) return code;
    return code.replace(
      /const (?:which|whichSync) = (?:async )?\(cmd, opt = \{\}\) => \{/g,
      (part) =>
        part +
        'const phinbelCommand=require(' +
        paths +
        ').lookup(cmd);if(phinbelCommand && opt.path===undefined)return opt.all?[phinbelCommand]:phinbelCommand;',
    );
  }
  if (name === '@actions/exec')
    code = code.replace(
      'this.toolPath = yield io.which(this.toolPath, true);',
      'this.toolPath = child.lookup(this.toolPath) || (yield io.which(this.toolPath, true));',
    );
  if (name === 'nano-spawn')
    code = code.replace('file = process.execPath;', 'file = process.execPath || file;');
  return code
    .replace(/require\((['"])(?:node:)?child_process\1\)/g, () => 'require(' + request + ')')
    .replace(/from (['"])(?:node:)?child_process\1/g, () => 'from ' + request);
}
