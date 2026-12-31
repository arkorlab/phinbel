import fs = require('node:fs');
type Callback = (error: Error | null, value?: string) => void;
type Source = string | Uint8Array | false;
interface Binding {
  put(name: string, data: Uint8Array): void;
  MagicBinding: {
    init(database: string, flags: number): number;
    new (): { detect(path: string, flags: number): string; delete(): void };
  };
}

const portable: {
  binding(): Promise<Binding>;
  database(): Uint8Array;
} = require('./portable/magic.js');

function read(source: string | Uint8Array) {
  return typeof source === 'string' ? fs.readFileSync(source) : source;
}

class Magic {
  readonly #flags: number;
  readonly #source: Source;
  constructor(source: Source | number = false, flags = 2) {
    this.#source = typeof source === 'number' ? false : source;
    this.#flags = typeof source === 'number' ? source : flags;
    if (!Number.isInteger(this.#flags)) throw new TypeError('Expected integer magic flags');
  }
  async #identify(input: string | Uint8Array) {
    const bytes = read(input);
    const db = this.#source === false ? portable.database() : read(this.#source);
    const mod = await portable.binding();
    mod.put('/magic.mgc', db);
    if (mod.MagicBinding.init('/magic.mgc', this.#flags) === -1)
      throw new Error('libmagic could not load the magic database');
    mod.put('/input', bytes);
    const magic = new mod.MagicBinding();
    try {
      const result = magic.detect('/input', -1);
      if (result.startsWith('ERROR: ')) throw new Error(result.slice(7));
      return result;
    } finally {
      magic.delete();
    }
  }
  #run(data: string | Uint8Array, callback: Callback) {
    if (typeof callback !== 'function') throw new TypeError('Expected a callback');
    this.#identify(data).then(
      (value) => callback(null, value),
      (error) => callback(error),
    );
  }
  detectFile(file: string, callback: Callback) {
    if (typeof file !== 'string') throw new TypeError('Expected a file path');
    this.#run(file, callback);
  }
  detect(bytes: Uint8Array, callback: Callback) {
    if (!(bytes instanceof Uint8Array)) throw new TypeError('Expected a buffer');
    this.#run(Uint8Array.from(bytes), callback);
  }
}

export = { Magic };
