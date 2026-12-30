import { invalid, range } from '../../validation.js';

export interface Output {
  write(data: string, callback?: (error?: Error | null) => void): boolean;
  columns?: number;
  isTTY?: boolean;
}
type Callback = () => void;
const csi = '\x1b[';
const down = csi + '0J';

function write(stream: Output | null, sequence: string, callback?: Callback) {
  if (callback !== undefined && typeof callback !== 'function')
    throw invalid('callback must be a function');
  if (stream && sequence) return stream.write(sequence, callback);
  if (callback) queueMicrotask(callback);
  return true;
}

function clear(dir: number) {
  return csi + (dir < 0 ? '1K' : dir > 0 ? '0K' : '2K');
}
function position(x: number, y?: number) {
  if (Number.isNaN(x) || Number.isNaN(y))
    throw Object.assign(new TypeError('Invalid cursor position'), {
      code: 'ERR_INVALID_ARG_VALUE',
    });
  if (typeof x !== 'number') {
    if (typeof y === 'number')
      throw Object.assign(new TypeError('Missing x coordinate'), {
        code: 'ERR_INVALID_CURSOR_POS',
      });
    return '';
  }
  return csi + (typeof y === 'number' ? y + 1 + ';' + (x + 1) + 'H' : x + 1 + 'G');
}
function move(dx: number, dy: number) {
  return (
    (dx ? csi + Math.abs(dx) + (dx < 0 ? 'D' : 'C') : '') +
    (dy ? csi + Math.abs(dy) + (dy < 0 ? 'A' : 'B') : '')
  );
}

export function clearLine(stream: Output | null, dir: number, callback?: Callback) {
  return write(stream, clear(dir), callback);
}
export function clearScreenDown(stream: Output | null, callback?: Callback) {
  return write(stream, down, callback);
}
export function cursorTo(
  stream: Output | null,
  x: number,
  y?: number | Callback,
  callback?: Callback,
) {
  if (typeof y === 'function') return write(stream, position(x), y);
  return write(stream, position(x, y), callback);
}
export function moveCursor(stream: Output | null, dx: number, dy: number, callback?: Callback) {
  return write(stream, move(dx, dy), callback);
}

function integer(name: string, value: number) {
  return range(name, value, Number.MIN_SAFE_INTEGER, Number.MAX_SAFE_INTEGER);
}

export class Readline {
  readonly #stream: Output;
  readonly #auto: boolean;
  #pending = '';

  constructor(stream: Output, { autoCommit = false } = {}) {
    if (!stream || typeof stream.write !== 'function') throw invalid('stream must be writable');
    if (typeof autoCommit !== 'boolean') throw invalid('autoCommit must be a boolean');
    this.#stream = stream;
    this.#auto = autoCommit;
  }
  #append(command: string) {
    if (this.#auto) queueMicrotask(() => this.#stream.write(command));
    else this.#pending += command;
    return this;
  }
  clearLine(dir: number) {
    return this.#append(clear(range('dir', dir, -1, 1)));
  }
  clearScreenDown() {
    return this.#append(down);
  }
  cursorTo(x: number, y?: number) {
    return this.#append(position(integer('x', x), y === undefined ? y : integer('y', y)));
  }
  moveCursor(dx: number, dy: number) {
    return this.#append(move(integer('dx', dx), integer('dy', dy)));
  }
  rollback() {
    this.#pending = '';
    return this;
  }
  commit() {
    const data = this.#pending;
    this.#pending = '';
    return new Promise<null>((resolve, reject) => {
      this.#stream.write(data, (error) => (error ? reject(error) : resolve(null)));
    });
  }
}
