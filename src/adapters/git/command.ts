import fs from 'node:fs';
import { join, relative, resolve } from 'node:path';

import * as git from 'isomorphic-git';

import { LocalChild } from '../commands/child.js';
import { gitLog } from './log.js';

type Repo = { fs: typeof fs; dir: string };
function unsupported(command: string): never {
  throw new Error('Unsupported local Git operation: ' + command);
}
function check(args: string[], allowed: string[]) {
  for (const arg of args) if (!allowed.includes(arg)) unsupported(arg);
}
function filename(dir: string, path: string) {
  const name = relative(dir, resolve(dir, path));
  if (name === '..' || name.startsWith('../') || name.split('/').includes('.git'))
    throw new Error('Path outside Git working tree');
  return name || '.';
}

async function status(repo: Repo, args: string[]) {
  check(args, ['--short', '--porcelain', '--porcelain=v1', '-b', '-s', '-u', '--null', '-z']);
  const sep = args.includes('--null') || args.includes('-z') ? '\0' : '\n';
  const rows = [];
  if (args.includes('-b')) {
    const branch = await git.currentBranch(repo);
    const born = branch && (await git.listBranches(repo)).includes(branch);
    rows.push('## ' + (branch ? (born ? '' : 'No commits yet on ') + branch : 'HEAD (no branch)'));
  }
  for (const [path, head, work, stage] of await git.statusMatrix(repo)) {
    if (head === work && stage === head) continue;
    const x = head === stage ? ' ' : !stage ? 'D' : !head ? 'A' : 'M';
    const y = work === stage ? ' ' : !work ? 'D' : 'M';
    rows.push((!head && !stage ? '??' : x + y) + ' ' + path);
  }
  return rows.length ? rows.join(sep) + sep : '';
}

async function commit(repo: Repo, args: string[]) {
  const parts = [];
  let allowEmpty = false;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '-m' && i + 1 < args.length) parts.push(args[++i]);
    else if (args[i] === '--allow-empty') allowEmpty = true;
    else unsupported(args[i]);
  }
  if (!parts.length) throw new Error('A commit message is required');
  const changes = (await git.statusMatrix(repo)).filter(([, head, , stage]) => head !== stage);
  if (!allowEmpty && !changes.length) throw new Error('Nothing staged for commit');
  const branch = await git.currentBranch(repo);
  const first = branch && !(await git.listBranches(repo)).includes(branch);
  const message = parts.join('\n\n');
  const oid = await git.commit({ ...repo, message });
  return (
    '[' +
    (branch || 'detached HEAD') +
    (first ? ' (root-commit)' : '') +
    ' ' +
    oid +
    '] ' +
    message.split('\n')[0] +
    '\n ' +
    changes.length +
    ' files changed\n'
  );
}

async function revParse(repo: Repo, args: string[]) {
  if (args.length === 1) {
    switch (args[0]) {
      case '--is-inside-work-tree':
        return 'true\n';
      case '--is-bare-repository':
        return 'false\n';
      case '--show-toplevel':
        return repo.dir + '\n';
      case '--git-dir':
        return '.git\n';
    }
  }
  const refs = args.filter((v) => !v.startsWith('-'));
  check(
    args.filter((v) => v.startsWith('-')),
    ['--short', '--verify', '--abbrev-ref'],
  );
  if (refs.length !== 1) unsupported('rev-parse');
  if (args.includes('--abbrev-ref') && refs[0] === 'HEAD')
    return ((await git.currentBranch(repo)) || 'HEAD') + '\n';
  const oid = await git.resolveRef({ ...repo, ref: refs[0] });
  return (args.includes('--short') ? oid.slice(0, 7) : oid) + '\n';
}

async function execute(file: string, commands: string[], cwd: string) {
  if (file !== 'git') unsupported('custom executable');
  const args = [...commands];
  if (args[0] === '-c' && args[1] === 'core.abbrev=40') args.splice(0, 2);
  const command = args.shift();
  // Report the actual backend and its version, never a guessed version
  // of a system Git binary.
  if (command === '--version' || command === 'version') {
    check(args, []);
    return 'git version ' + git.version() + ' (isomorphic-git)\n';
  }
  if (command === 'init') {
    const bare = args.includes('--bare');
    const branch = args.find((v) => v.startsWith('--initial-branch='))?.slice(17);
    check(
      args.filter((v) => !v.startsWith('--initial-branch=')),
      ['--bare'],
    );
    const dir = resolve(cwd);
    const path = bare ? dir : join(dir, '.git');
    const exists = fs.existsSync(join(path, 'HEAD'));
    await git.init({ fs, dir, bare, defaultBranch: branch ?? 'master' });
    return (
      (exists ? 'Reinitialized existing' : 'Initialized empty') +
      ' Git repository in ' +
      path +
      '/\n'
    );
  }
  const dir = await git.findRoot({ fs, filepath: cwd }).catch(() => {
    throw new Error('fatal: not a git repository (or any of the parent directories): .git');
  });
  const repo = { fs, dir };
  switch (command) {
    case 'log':
      return gitLog(dir, args);
    case 'status':
      return status(repo, args);
    case 'rev-parse':
      return revParse(repo, args);
    case 'commit':
      return commit(repo, args);
    case 'config': {
      const options = args.filter((v) => v.startsWith('--'));
      check(options, ['--local', '--add']);
      const [path, value, ...extras] = args.filter((v) => !v.startsWith('--'));
      if (
        !['user.name', 'user.email'].includes(path) ||
        extras.length ||
        /[\r\n\0]/.test(value ?? '')
      )
        unsupported('config');
      if (value === undefined) return ((await git.getConfig({ ...repo, path })) ?? '') + '\n';
      await git.setConfig({ ...repo, path, value, append: options.includes('--add') });
      return '';
    }
    case 'add': {
      for (const path of args) {
        if (path === '--') continue;
        if (path.startsWith('-')) unsupported('add ' + path);
        await git.add({ ...repo, filepath: filename(dir, path) });
      }
      return '';
    }
    case 'ls-files': {
      check(args, ['-z']);
      const files = await git.listFiles(repo);
      const end = args.includes('-z') ? '\0' : '\n';
      return files.length ? files.join(end) + end : '';
    }
    case 'branch': {
      check(args, ['--show-current', '--list', '-v']);
      const branch = await git.currentBranch(repo);
      if (args.includes('--show-current')) return branch ? branch + '\n' : '';
      const list = [];
      for (const name of await git.listBranches(repo)) {
        let line = (name === branch ? '* ' : '  ') + name;
        if (args.includes('-v')) {
          const { oid, commit } = (await git.log({ ...repo, ref: name, depth: 1 }))[0];
          line += ' ' + oid.slice(0, 7) + ' ' + commit.message.split('\n')[0];
        }
        list.push(line);
      }
      return list.length ? list.join('\n') + '\n' : '';
    }
    default:
      return unsupported(command ?? 'missing command');
  }
}
export function spawn(file: string, args: string[], options: { cwd?: string } = {}) {
  return new LocalChild().start(async (child) => {
    const result = await execute(file, args, options.cwd ?? process.cwd());
    if (!child.killed && result) child.stdout.write(result);
    return 0;
  });
}
