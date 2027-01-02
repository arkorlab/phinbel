import fs from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';

import seven, { type SevenZipModuleFactory, type FileSystem } from '7z-wasm';

import { LocalChild } from './child.js';

const create = seven as unknown as SevenZipModuleFactory;
export function binary() {
  const names = fs
    .readdirSync('/bundle', { recursive: true, encoding: 'utf8' })
    .filter((name) => /(?:^|\/)7zz(?:-[\w]+)?\.wasm$/.test(name));
  if (names.length !== 1) throw new Error('Expected one linked 7-Zip Wasm module');
  return join('/bundle', names[0]);
}

function fileName(name: string) {
  if (!name || name === '.' || name === '..' || /[\x00\\/:]/.test(name))
    throw new Error('Invalid archive entry');
  return name;
}
function upload(disk: FileSystem, source: string, path: string) {
  const stat = fs.lstatSync(source);
  if (stat.isDirectory()) {
    disk.mkdir(path);
    for (const name of fs.readdirSync(source))
      upload(disk, join(source, name), path + '/' + fileName(name));
  } else if (stat.isFile()) {
    disk.writeFile(path, fs.readFileSync(source));
  } else throw new Error('Archive inputs must be regular files or directories');
}
function destination(path: string) {
  if (!path.startsWith('/tmp/')) throw new Error('Archive output must be under /tmp');
  // A pre-existing symlink must not redirect writes out of the destination.
  for (let p = path; p !== '/tmp'; p = dirname(p)) {
    if (fs.lstatSync(p, { throwIfNoEntry: false })?.isSymbolicLink())
      throw new Error('Refusing to write through a symlink');
  }
}
function download(disk: FileSystem, path: string, target: string) {
  for (const name of disk.readdir(path)) {
    if (name === '.' || name === '..') continue;
    const entry = path + '/' + fileName(name);
    const dest = join(target, name);
    destination(dest);
    const { mode } = disk.lstat(entry);
    if (disk.isDir(mode)) {
      fs.mkdirSync(dest, { recursive: true });
      download(disk, entry, dest);
    } else if (disk.isFile(mode)) {
      fs.mkdirSync(target, { recursive: true });
      fs.writeFileSync(dest, disk.readFile(entry));
    } else throw new Error('Refusing to extract a non-regular file');
  }
}

function parse(args: string[], cwd: string) {
  const [command, ...argv] = args;
  if (!['l', 'a', 'x', 'e', 't'].includes(command))
    throw new Error('Unsupported 7-Zip command: ' + command);
  const flags = [],
    files = [];
  let positional = false,
    dest = cwd;
  for (const arg of argv) {
    if (!positional && arg === '--') {
      positional = true;
      continue;
    }
    if (!positional && arg.startsWith('-')) {
      if (arg.startsWith('-o')) dest = resolve(cwd, arg.slice(2));
      else if (
        /^-(?:y|ba|slt|sccUTF-8|bb[0-3]|bd|bs[ope][0-2]|t\w+|mx=?[0-9]|ao[aust]|r-?|i!.+|x!.+|mmt=?1)$/i.test(
          arg,
        )
      )
        flags.push(arg);
      else throw new Error('Unsupported 7-Zip flag: ' + arg);
    } else {
      if (arg.startsWith('@')) throw new Error('7-Zip list files require a host');
      files.push(arg);
    }
  }
  if (!files.length) throw new Error('Missing archive path');
  const archive = resolve(cwd, files.shift()!);
  return { command, archive, dest, files, flags };
}

// Use a private MEMFS for each invocation. Do not mount workerd's /tmp
// into the archive reader or forward user-supplied arguments to a shell.
export function spawn(tool: string, args: string[], options: { cwd?: string } = {}) {
  return new LocalChild().start(async (child) => {
    if (!['7z', '7zz', '7za'].includes(tool) && tool !== binary())
      throw new Error('External 7-Zip executables are unavailable');
    const cwd = resolve(options.cwd ?? process.cwd());
    const { command, archive, dest, files, flags } = parse(args.map(String), cwd);
    const stdout: string[] = [],
      stderr: string[] = [];
    const engine = await create({
      print: (line) => {
        stdout.push(line);
      },
      printErr: (line) => {
        stderr.push(line);
      },
      stdin: () => {
        throw new Error('Interactive 7-Zip prompts are unavailable');
      },
    });
    const disk = engine.FS;
    disk.mkdir('/in');
    disk.mkdir('/out');
    disk.chdir('/in');
    const path = '/tmp/' + fileName(basename(archive));
    if (command !== 'a' || fs.existsSync(archive)) disk.writeFile(path, fs.readFileSync(archive));
    if (command === 'a') {
      destination(archive);
      if (!files.length) throw new Error('Missing archive entries');
      for (let i = 0; i < files.length; i++) {
        const source = resolve(cwd, files[i]);
        const name = fileName(basename(source));
        upload(disk, source, '/in/' + name);
        files[i] = './' + name;
      }
    }
    const extract = command === 'x' || command === 'e';
    if (extract) flags.push('-o/out', '-y');
    const status = Number(
      engine.callMain([command, '-mmt=1', ...new Set(flags), '--', path, ...files]) ?? 0,
    );
    if (stdout.length) child.stdout.write(stdout.join('\n') + '\n');
    if (stderr.length) child.stderr.write(stderr.join('\n') + '\n');
    if (status && !stderr.length) child.stderr.write('7-Zip exited with status ' + status + '\n');
    if (!status) {
      if (command === 'a') fs.writeFileSync(archive, disk.readFile(path));
      if (extract) download(disk, '/out', dest);
    }
    return status;
  });
}
