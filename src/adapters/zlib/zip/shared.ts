import { Buffer as NodeBuffer } from 'node:buffer';

// In a plain Worker the build substitutes the same bundled Buffer used by zlib.
export const Bytes = globalThis.Buffer ?? NodeBuffer;
export type Input = ArrayBuffer | ArrayBufferView;
export type Method = 'deflate' | 'store' | 'zstd';
export interface EntryOptions {
  method?: Method;
  mode?: number;
  comment?: string;
  modified?: Date;
}
export interface ArchiveOptions {
  comment?: string;
  baseOffset?: number;
}
export interface ReadOptions {
  maxSize?: number;
  verify?: boolean;
}

export function error(code: string, message: string) {
  return Object.assign(new Error(message), { code });
}

export function invalid(message: string): never {
  throw error('ERR_ZIP_INVALID_ARCHIVE', message);
}

export function unsupported(message: string): never {
  throw error('ERR_ZIP_UNSUPPORTED_FEATURE', message);
}

export function limitError(message: string, archive = false): never {
  throw Object.assign(new RangeError(message), {
    code: archive ? 'ERR_ZIP_ARCHIVE_TOO_LARGE' : 'ERR_ZIP_ENTRY_TOO_LARGE',
  });
}

export function badArgument(name: string, value = false): never {
  throw Object.assign(new TypeError('Invalid ZIP ' + name), {
    code: value ? 'ERR_INVALID_ARG_VALUE' : 'ERR_INVALID_ARG_TYPE',
  });
}

export function text(value: string, name: string) {
  if (typeof value !== 'string') badArgument(name);
  return value;
}

export function integer(value: number, name: string, max = Number.MAX_SAFE_INTEGER) {
  if (typeof value !== 'number') badArgument(name);
  if (!Number.isSafeInteger(value) || value < 0 || value > max) {
    throw Object.assign(new RangeError(name + ' is out of range'), { code: 'ERR_OUT_OF_RANGE' });
  }
  return value;
}

export function view(data: Input) {
  if (ArrayBuffer.isView(data)) return Bytes.from(data.buffer, data.byteOffset, data.byteLength);
  if (data instanceof ArrayBuffer) return Bytes.from(data);
  badArgument('data');
}

export function encoded(value: string, field: string) {
  const bytes = Bytes.from(text(value, field));
  if (bytes.length > 0xffff)
    limitError(field + ' exceeds 65535 bytes', field === 'archive comment');
  return bytes;
}

export function settings(
  options: ArchiveOptions | string = {},
  original = Bytes.alloc(0) as Buffer,
) {
  const { comment, baseOffset = 0 } = typeof options === 'string' ? { comment: options } : options;
  return {
    comment: comment === undefined ? original : encoded(comment, 'archive comment'),
    baseOffset: integer(baseOffset, 'baseOffset'),
  };
}

export interface Header {
  name: string;
  nameBuffer: Buffer;
  comment: string;
  commentBuffer: Buffer;
  mode: number;
  modified: Date;
  symlink: boolean;
  originalAttributes?: {
    madeBy: number;
    external: number;
    unicodePath?: Buffer;
    unicodeComment?: Buffer;
  };
  flags: number;
  method: number;
  crc32: number;
  size: number;
  compressedSize: number;
}

export interface Source {
  readonly closed?: boolean;
  length: number;
  read(offset: number, length: number): Buffer;
}

export function memory(data: Input): Source {
  const buffer = view(data);
  return {
    length: buffer.length,
    read: (offset, length) => buffer.subarray(offset, offset + length),
  };
}

// ZIP64 uses unsigned integers. Never round a size or offset to another member.
export function read64(data: Buffer, pos: number) {
  const n = data.readUInt32LE(pos) + data.readUInt32LE(pos + 4) * 0x100000000;
  if (!Number.isSafeInteger(n)) limitError('ZIP64 value exceeds the safe integer range', true);
  return n;
}

export function write64(data: Buffer, value: number, pos: number) {
  if (!Number.isSafeInteger(value)) limitError('ZIP64 value exceeds the safe integer range', true);
  data.writeUInt32LE(value >>> 0, pos);
  data.writeUInt32LE(Math.floor(value / 0x100000000), pos + 4);
}

export const local = 0x04034b50;
export const central = 0x02014b50;
export const end = 0x06054b50;
export const end64 = 0x06064b50;
export const locator = 0x07064b50;
export const max32 = 0xffffffff;
