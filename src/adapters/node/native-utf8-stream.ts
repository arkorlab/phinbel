import { Buffer } from 'node:buffer';
import { EventEmitter } from 'node:events';
import host, { type Utf8StreamOptions } from 'node:fs';
import { dirname } from 'node:path';

import { invalid, range } from '../validation.js';
import { invalidValue } from './common.js';

type Callback = (error: NodeJS.ErrnoException | null) => void;
type Options = Utf8StreamOptions & { fs?: typeof host };

// Pipes, terminals and some virtual descriptors cannot be synchronized.
function unsupportedSync(error: NodeJS.ErrnoException | null) {
  return (
    !!error?.code && ['EBADF', 'EINVAL', 'ENOTSUP', 'EOPNOTSUPP', 'EROFS'].includes(error.code)
  );
}

function stateError(message: string) {
  return Object.assign(new Error(message), { code: 'ERR_INVALID_STATE' });
}

// The VFS owns all reads, writes and descriptors. Buffer small writes until
// the threshold, an explicit flush, a timer or end() requests a drain.
export class Utf8Stream extends EventEmitter {
  readonly append: boolean;
  readonly contentMode: 'utf8' | 'buffer';
  readonly fsync: boolean;
  readonly maxLength: number;
  readonly minLength: number;
  readonly mkdir: boolean;
  readonly mode?: number | string;
  readonly periodicFlush: number;
  readonly sync: boolean;
  #fs: typeof host;
  #maxWrite: number;
  #retry?: Options['retryEAGAIN'];
  #fd = -1;
  #file: string | null = null;
  #writing = false;
  #chunks: (string | Buffer)[] = [];
  #length = 0;
  #inFlight = 0;
  #flushes: Callback[] = [];
  #reopen?: string;
  #timer?: ReturnType<typeof setInterval>;
  #ending = false;
  #destroyed = false;
  #closed = false;

  constructor(options: Options = {}) {
    super();
    if (!options || typeof options !== 'object' || Array.isArray(options))
      throw invalid('options must be an object');
    const dest = options.fd ?? options.dest;
    if (typeof dest !== 'string' && typeof dest !== 'number')
      throw invalid('fd or dest must be a file descriptor or path');
    for (const key of ['sync', 'fsync', 'append', 'mkdir'] as const) {
      if (options[key] != null && typeof options[key] !== 'boolean')
        throw invalid(key + ' must be a boolean');
    }
    if (options.retryEAGAIN !== undefined && typeof options.retryEAGAIN !== 'function')
      throw invalid('retryEAGAIN must be a function');
    if (options.fs != null && typeof options.fs !== 'object') throw invalid('fs must be an object');
    this.#fs = options.fs ?? host;
    this.#retry = options.retryEAGAIN;
    this.contentMode = options.contentMode === undefined ? 'utf8' : options.contentMode;
    if (this.contentMode !== 'utf8' && this.contentMode !== 'buffer')
      throw invalidValue('contentMode');
    this.append = options.append ?? true;
    this.sync = options.sync ?? false;
    this.fsync = options.fsync ?? false;
    this.mkdir = options.mkdir ?? false;
    this.mode = options.mode;
    this.minLength = range('minLength', options.minLength ?? 0, 0, 0xffffffff);
    this.maxLength = range('maxLength', options.maxLength ?? 0, 0, 0xffffffff);
    this.#maxWrite = range('maxWrite', options.maxWrite ?? 16384, 0, 0xffffffff) || 16384;
    this.periodicFlush = range('periodicFlush', options.periodicFlush ?? 0, 0, 0xffffffff);
    if (this.minLength >= this.#maxWrite) throw invalidValue('minLength');
    if (typeof dest === 'number') {
      this.#fd = dest;
      queueMicrotask(() => this.emit('ready'));
    } else this.#open(dest);
    if (this.periodicFlush) {
      this.#timer = setInterval(() => {
        if (this.#length && !this.#ending) this.flush();
      }, this.periodicFlush);
      this.#timer.unref?.();
    }
  }

  get fd() {
    return this.#fd;
  }
  get file() {
    return this.#file;
  }
  get writing() {
    return this.#writing;
  }

  #open(file: string) {
    const fs = this.#fs;
    const flags = this.append ? 'a' : 'w';
    const opened = (error: NodeJS.ErrnoException | null, fd: number) => {
      this.#writing = false;
      if (error) return this.#fail(error);
      const previous = this.#fd;
      this.#file = file;
      this.#fd = fd;
      if (previous > 2 && previous !== fd)
        fs.close(previous, (error) => {
          if (error) this.emit('error', error);
        });
      if (this.sync) queueMicrotask(() => this.emit('ready'));
      else this.emit('ready');
      this.#drain();
    };
    if (this.sync) {
      if (this.mkdir) fs.mkdirSync(dirname(file), { recursive: true });
      opened(null, fs.openSync(file, flags, this.mode));
    } else {
      this.#writing = true;
      const open = () => fs.open(file, flags, this.mode, opened);
      if (this.mkdir)
        fs.mkdir(dirname(file), { recursive: true }, (error) =>
          error ? opened(error, -1) : open(),
        );
      else open();
    }
  }

  #check() {
    if (this.#ending || this.#destroyed) throw stateError('Utf8Stream is closed');
  }

  write(data: string | NodeJS.ArrayBufferView) {
    this.#check();
    if (this.contentMode === 'buffer' ? !ArrayBuffer.isView(data) : typeof data !== 'string')
      throw invalid('Invalid data for ' + this.contentMode + ' mode');
    const chunk =
      typeof data === 'string' ? data : Buffer.from(data.buffer, data.byteOffset, data.byteLength);
    if (this.maxLength && this.#length + this.#inFlight + chunk.length > this.maxLength) {
      this.emit('drop', data);
    } else if (chunk.length) {
      this.#chunks.push(chunk);
      this.#length += chunk.length;
      this.#drain();
    }
    // Match Node's high water mark independently of the batch size.
    return this.#length + this.#inFlight < Math.max(this.minLength, 16387);
  }

  // The string thresholds count UTF-16 units. Convert a whole batch once
  // and track partial writes in bytes, even in the middle of a code point.
  #take() {
    let count = 1;
    let size = this.#chunks[0].length;
    while (count < this.#chunks.length && size + this.#chunks[count].length <= this.#maxWrite)
      size += this.#chunks[count++].length;
    const batch = this.#chunks.splice(0, count);
    this.#length -= size;
    return this.contentMode === 'buffer'
      ? Buffer.concat(batch as Buffer[])
      : Buffer.from(batch.join(''));
  }

  #retryWrite(error: NodeJS.ErrnoException, bytes: number, retries: number) {
    if (error.code !== 'EAGAIN' && error.code !== 'EBUSY') return false;
    return this.#retry ? this.#retry(error, bytes, this.#length) : retries < 8;
  }

  #writeSync(data: Buffer) {
    let retries = 0;
    while (data.length) {
      let n;
      try {
        n = this.#fs.writeSync(this.#fd, data);
      } catch (error) {
        if (this.#retryWrite(error as NodeJS.ErrnoException, data.length, retries++)) continue;
        throw error;
      }
      if (!Number.isInteger(n) || n <= 0 || n > data.length)
        throw stateError('Invalid write count');
      data = data.subarray(n);
      retries = 0;
    }
    if (this.fsync) this.#fs.fsyncSync(this.#fd);
  }

  async #write(data: Buffer) {
    let retries = 0;
    while (data.length && !this.#destroyed) {
      let n;
      try {
        n = await new Promise<number>((resolve, reject) => {
          this.#fs.write(this.#fd, data, (error, n) => (error ? reject(error) : resolve(n)));
        });
      } catch (error) {
        if (!this.#retryWrite(error as NodeJS.ErrnoException, data.length, retries++)) throw error;
        await new Promise((resolve) => setTimeout(resolve, 1));
        continue;
      }
      if (!Number.isInteger(n) || n <= 0 || n > data.length)
        throw stateError('Invalid write count');
      data = data.subarray(n);
      retries = 0;
    }
    if (this.fsync) this.#fs.fsyncSync(this.#fd);
  }

  #drain() {
    if (this.#writing || this.#closed) return;
    if (this.#reopen !== undefined && !this.#destroyed) {
      const file = this.#reopen;
      this.#reopen = undefined;
      return this.#open(file);
    }
    while (
      this.#length &&
      (this.#ending || this.#flushes.length || this.#length >= this.minLength)
    ) {
      const before = this.#length;
      const data = this.#take();
      this.#writing = true;
      if (!this.sync) {
        this.#inFlight = before - this.#length;
        void this.#write(data).then(
          () => {
            this.#inFlight = 0;
            this.emit('write', data.length);
            this.#writing = false;
            if (!this.#ending && (!this.#length || this.#length < this.minLength))
              this.emit('drain');
            this.#drain();
          },
          (error) => this.#fail(error),
        );
        return;
      }
      try {
        try {
          this.#writeSync(data);
        } catch (error) {
          return this.#fail(error as NodeJS.ErrnoException);
        }
        this.emit('write', data.length);
      } finally {
        this.#writing = false;
      }
    }
    if (this.#flushes.length) {
      const callbacks = this.#flushes.splice(0);
      this.#writing = true;
      const flushed = (error: NodeJS.ErrnoException | null) => {
        this.#writing = false;
        for (const cb of callbacks) cb(error);
        this.#drain();
      };
      if (this.fsync || this.#destroyed) queueMicrotask(() => flushed(null));
      else
        this.#fs.fsync(this.#fd, (error) => {
          flushed(unsupportedSync(error) ? null : error);
        });
    } else if (this.#ending) this.#close();
  }

  flush(callback: Callback = () => {}) {
    if (typeof callback !== 'function') throw invalid('callback must be a function');
    if (this.#closed) return queueMicrotask(() => callback(stateError('Utf8Stream is closed')));
    this.#flushes.push(callback);
    this.#drain();
  }

  flushSync() {
    this.#check();
    if (this.#fd < 0) throw stateError('Invalid file descriptor');
    // As in Node, the in-flight batch belongs to the async write. Only
    // later queued data can be flushed synchronously, possibly out of order.
    while (this.#length) this.#writeSync(this.#take());
    if (!this.fsync) {
      try {
        this.#fs.fsyncSync(this.#fd);
      } catch (error) {
        if (!unsupportedSync(error as NodeJS.ErrnoException)) throw error;
      }
    }
  }

  reopen(file = this.#file) {
    this.#check();
    if (file === null)
      throw Object.assign(new Error('A path is required to reopen a descriptor'), {
        code: 'ERR_OPERATION_FAILED',
      });
    if (typeof file !== 'string') throw invalid('file must be a path');
    this.#reopen = file;
    this.#drain();
  }

  end() {
    this.#check();
    this.#ending = true;
    this.#drain();
  }

  destroy() {
    if (this.#closed) return;
    this.#destroyed = this.#ending = true;
    this.#chunks = [];
    this.#length = 0;
    this.#drain();
  }

  #fail(error: NodeJS.ErrnoException) {
    this.#writing = false;
    const callbacks = this.#flushes.splice(0);
    this.destroy();
    for (const callback of callbacks) callback(error);
    this.emit('error', error);
  }

  #close() {
    this.#closed = true;
    clearInterval(this.#timer);
    const done = (error: NodeJS.ErrnoException | null) => {
      if (error) this.emit('error', error);
      else if (!this.#destroyed) this.emit('finish');
      this.emit('close');
    };
    if (this.#fd > 2) this.#fs.close(this.#fd, done);
    else queueMicrotask(() => done(null));
  }
}
