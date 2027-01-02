import fs = require('node:fs');
import path = require('node:path');

type Pair = [Buffer, Buffer];
type Options = { createIfMissing?: boolean; errorIfExists?: boolean };
const signature = Buffer.from('Phinbel KV 1\n');

function directory(location: string) {
  if (!location || typeof location !== 'string')
    throw new TypeError('A non-empty location string is required');
  const dir = path.resolve(location);
  if (!dir.startsWith('/tmp/')) throw new Error('Worker databases require a directory under /tmp');
  return dir;
}

// This is an internal snapshot format, never a LevelDB file. Accept only an
// empty directory or our own snapshot. No host or isolate-global storage.
function decode(data: Buffer): Pair[] {
  const invalid = () => new Error('Invalid Phinbel KV snapshot');
  if (!data.subarray(0, signature.length).equals(signature)) throw invalid();
  const entries: Pair[] = [];
  let offset = signature.length;
  while (offset < data.length) {
    if (data.length - offset < 8) throw invalid();
    const key = data.readUInt32LE(offset);
    const value = data.readUInt32LE(offset + 4);
    offset += 8;
    const next = offset + key + value;
    if (next > data.length) throw invalid();
    entries.push([data.subarray(offset, offset + key), data.subarray(offset + key, next)]);
    offset = next;
  }
  return entries;
}

function encode(entries: Pair[]) {
  const size = entries.reduce((sum, [k, v]) => sum + 8 + k.length + v.length, signature.length);
  const data = Buffer.alloc(size);
  let offset = signature.copy(data);
  for (const [key, value] of entries) {
    data.writeUInt32LE(key.length, offset);
    data.writeUInt32LE(value.length, offset + 4);
    offset += 8;
    data.set(key, offset);
    data.set(value, offset + key.length);
    offset += key.length + value.length;
  }
  return data;
}

class Store {
  readonly #dir: string;
  readonly #file: string;
  readonly #lock: string;
  #owner?: string;

  constructor(location: string, kind: 'level' | 'lmdb' | 'node-lmdb' = 'level') {
    this.#dir = directory(location);
    this.#file = path.join(this.#dir, '.phinbel-' + kind);
    this.#lock = this.#file + '.lock';
  }

  open(options: Options): Pair[] {
    const exists = fs.existsSync(this.#file);
    if (!exists && options.createIfMissing === false)
      throw Object.assign(new Error('Database does not exist'), {
        code: 'LEVEL_DATABASE_NOT_FOUND',
      });
    if (exists && options.errorIfExists)
      throw Object.assign(new Error('Database already exists'), { code: 'LEVEL_DATABASE_EXISTS' });
    fs.mkdirSync(this.#dir, { recursive: true });
    if (!fs.realpathSync(this.#dir).startsWith('/tmp/'))
      throw new Error('Database must be under /tmp');
    const owner = crypto.randomUUID();
    try {
      fs.writeFileSync(this.#lock, owner, { flag: 'wx' });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      throw Object.assign(new Error('Database is locked'), { code: 'LEVEL_LOCKED', cause: error });
    }
    this.#owner = owner;
    try {
      for (const name of fs.readdirSync(this.#dir)) {
        const file = path.join(this.#dir, name);
        if (file !== this.#lock && (file !== this.#file || !fs.lstatSync(file).isFile()))
          throw new Error('Expected an empty directory or a matching Phinbel snapshot');
      }
      if (!exists) fs.writeFileSync(this.#file, signature, { flag: 'wx' });
      return decode(fs.readFileSync(this.#file));
    } catch (error) {
      this.release();
      throw error;
    }
  }

  private check() {
    if (!this.#owner || fs.readFileSync(this.#lock, 'utf8') !== this.#owner)
      throw new Error('Database lock lost');
  }

  close(entries: Pair[]) {
    this.check();
    const temp = this.#file + '.' + this.#owner;
    try {
      fs.writeFileSync(temp, encode(entries), { flag: 'wx' });
      try {
        fs.renameSync(temp, this.#file);
      } catch (error) {
        fs.unlinkSync(temp);
        throw error;
      }
    } finally {
      this.release();
    }
  }

  release() {
    if (!this.#owner) return;
    this.check();
    fs.unlinkSync(this.#lock);
    this.#owner = undefined;
  }

  static destroy(location: string) {
    const db = new Store(location);
    if (!fs.existsSync(db.#dir)) return;
    db.open({ createIfMissing: false });
    try {
      fs.unlinkSync(db.#file);
    } finally {
      db.release();
    }
    fs.rmdirSync(db.#dir);
  }
}

export = Store;
