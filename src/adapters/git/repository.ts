import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';

// This part of the git2 API is synchronous. Keep the repository layout
// interoperable with the asynchronous JS Git implementation.
function text(file: string) {
  try {
    return readFileSync(file, 'utf8').trim();
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
  }
}
function valid(name: string) {
  return (
    name.startsWith('refs/') &&
    name.length > 5 &&
    !/[\x00-\x20\x7f\\:?*~^[\]]|\.\.|@\{|\/\.|\/\/|\.lock(?:\/|$)|[./]$/.test(name)
  );
}
function readRef(root: string, name: string) {
  if (!valid(name)) throw new Error('Invalid reference: ' + name);
  const loose = text(join(root, name));
  if (loose) return loose;
  const lines = text(join(root, 'packed-refs'))?.split(/\r?\n/) ?? [];
  return lines.find((line) => line.endsWith(' ' + name))?.split(' ')[0];
}
export class Reference {
  static isValidName = valid;
  constructor(
    private ref: string,
    private oid: string,
  ) {}
  kind() {
    return 0;
  }
  name() {
    return this.ref;
  }
  shorthand() {
    return this.ref.replace(/^refs\/(?:heads|tags|remotes)\//, '');
  }
  target() {
    return this.oid;
  }
  symbolicTarget() {
    return null;
  }
  isBranch() {
    return this.ref.startsWith('refs/heads/');
  }
  isRemote() {
    return this.ref.startsWith('refs/remotes/');
  }
  isNote() {
    return this.ref.startsWith('refs/notes/');
  }
  isTag() {
    return this.ref.startsWith('refs/tags/');
  }
  resolve() {
    return this;
  }
}

function init(dir: string, bare: boolean) {
  const base = bare ? resolve(dir) : resolve(dir, '.git');
  const existing = existsSync(join(base, 'HEAD'));
  for (const part of [
    'branches',
    'hooks',
    'info',
    'objects/info',
    'objects/pack',
    'refs/heads',
    'refs/tags',
  ])
    mkdirSync(join(base, part), { recursive: true });
  if (!existing) {
    writeFileSync(join(base, 'HEAD'), 'ref: refs/heads/master\n', { flag: 'wx' });
    if (!existsSync(join(base, 'config')))
      writeFileSync(
        join(base, 'config'),
        '[core]\n\trepositoryformatversion = 0\n\tfilemode = false\n\tbare = ' + bare + '\n',
        { flag: 'wx' },
      );
  }
  return new Repository(dir);
}

export class Repository {
  private base: string;
  private tree: string | null;
  private disposed = false;
  static init(path: string) {
    return init(path, false);
  }
  static initBare(path: string) {
    return init(path, true);
  }
  static discover(path: string) {
    for (let current = resolve(path); ; current = dirname(current)) {
      if (
        existsSync(join(current, '.git')) ||
        (existsSync(join(current, 'HEAD')) && existsSync(join(current, 'objects')))
      )
        return new Repository(current);
      if (current === dirname(current)) throw new Error('No Git repository at ' + path);
    }
  }
  constructor(path: string) {
    const full = resolve(path);
    const normal = existsSync(join(full, '.git'));
    this.base = normal ? join(full, '.git') : full;
    if (
      !statSync(join(this.base, 'HEAD'), { throwIfNoEntry: false })?.isFile() ||
      !existsSync(join(this.base, 'objects'))
    )
      throw new Error('Invalid Git repository at ' + path);
    const bare = /^\s*bare\s*=\s*true\s*$/im.test(text(join(this.base, 'config')) ?? '');
    this.tree = bare ? null : normal ? full : basename(full) === '.git' ? dirname(full) : null;
  }
  dispose() {
    this.disposed = true;
  }
  free() {
    this.dispose();
  }
  path() {
    if (this.disposed) throw new Error('Repository has been disposed');
    return this.base + '/';
  }
  workdir() {
    this.path();
    return this.tree && this.tree + '/';
  }
  isShallow() {
    return Boolean(text(join(this.path(), 'shallow')));
  }
  isWorktree() {
    return existsSync(join(this.path(), 'commondir'));
  }
  isEmpty() {
    const head = text(join(this.path(), 'HEAD'));
    return !!head?.startsWith('ref: ') && !readRef(this.base, head.slice(5));
  }
  head() {
    const raw = text(join(this.path(), 'HEAD'));
    const name = raw?.startsWith('ref: ') ? raw.slice(5) : 'HEAD';
    const target = name === 'HEAD' ? raw : readRef(this.base, name);
    if (!target || !/^[\da-f]{40}$/i.test(target))
      throw new Error('Unborn or invalid Git reference: ' + name);
    return new Reference(name, target);
  }
  remotes() {
    const config = text(join(this.path(), 'config')) ?? '';
    return [...config.matchAll(/^\s*\[remote\s+"([^"]+)"\]/gim)].map((m) => m[1]);
  }
}
