import { crc32 } from 'node:zlib';

import {
  central,
  end,
  end64,
  type Header,
  invalid,
  local,
  locator,
  max32,
  read64,
  type Source,
  unsupported,
} from './shared.js';

const cp437 =
  'ÇüéâäàåçêëèïîìÄÅÉæÆôöòûùÿÖÜ¢£¥₧ƒáíóúñÑªº¿⌐¬½¼¡«»░▒▓│┤╡╢╖╕╣║╗╝╜╛┐' +
  '└┴┬├─┼╞╟╚╔╩╦╠═╬╧╨╤╥╙╘╒╓╫╪┘┌█▄▌▐▀αßΓπΣσµτΦΘΩδ∞φε∩≡±≥≤⌠⌡÷≈°∙·√ⁿ²■\u00a0';

export function decode(bytes: Buffer, utf8 = false) {
  // Node accepts valid UTF-8 even when the language flag is clear,
  // including in the archive comment (which has no encoding flag).
  if (utf8) return bytes.toString('utf8');
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    let value = '';
    for (const b of bytes) value += b < 128 ? String.fromCharCode(b) : cp437[b - 128];
    return value;
  }
}

function read(source: Source, offset: number, length: number) {
  if (offset < 0 || length < 0 || offset > source.length - length) invalid('Truncated ZIP record');
  const data = source.read(offset, length);
  if (data.length !== length) invalid('Short ZIP read');
  return data;
}

// Scan just the tail. Prefer a footer whose comment ends at EOF over a
// signature inside that comment, but allow trailing bytes after an archive.
function footer(source: Source) {
  const start = Math.max(0, source.length - 22 - 0xffff);
  const tail = read(source, start, source.length - start);
  let found = -1;
  let exact = false;
  for (let i = tail.length - 22; i >= 0; --i) {
    if (tail.readUInt32LE(i) !== end) continue;
    const remaining = tail.length - i - 22 - tail.readUInt16LE(i + 20);
    if (remaining < 0) continue;
    if (remaining === 0) {
      if (exact) invalid('Ambiguous end of central directory');
      exact = true;
      found = i;
    } else if (found < 0) found = i;
  }
  if (found < 0) invalid('No end of central directory record found');
  const data = tail.subarray(found);
  const comment = data.subarray(22, 22 + data.readUInt16LE(20));
  let position = start + found;
  let count = data.readUInt16LE(10);
  let size = data.readUInt32LE(12);
  let offset = data.readUInt32LE(16);
  if (data.readUInt32LE(4) || data.readUInt16LE(8) !== count) unsupported('Multi-disk ZIP');
  const pointer = position >= 20 ? read(source, position - 20, 20) : undefined;
  if (pointer?.readUInt32LE(0) === locator) {
    if (pointer.readUInt32LE(4) || pointer.readUInt32LE(16) !== 1) unsupported('Multi-disk ZIP64');
    let pos = read64(pointer, 8);
    // An executable preamble can shift all ZIP-relative offsets together.
    if (pos > position - 76 || read(source, pos, 4).readUInt32LE(0) !== end64) pos = position - 76;
    const record = read(source, pos, 56);
    if (record.readUInt32LE(0) !== end64 || read64(record, 4) !== position - 20 - pos - 12)
      invalid('Invalid ZIP64 end record');
    count = read64(record, 32);
    if (read64(record, 16) || read64(record, 24) !== count) unsupported('Multi-disk ZIP64');
    size = read64(record, 40);
    offset = read64(record, 48);
    position = pos;
  }
  if (size > position || count > Math.floor(size / 46)) invalid('Invalid ZIP directory size');
  const base = position - size - offset;
  if (base < 0) invalid('Invalid ZIP directory offset');
  return { offset: offset + base, count, base, position, comment };
}

type Fields = Map<number, Buffer>;
function fields(data: Buffer) {
  const result: Fields = new Map();
  for (let i = 0; i + 4 <= data.length;) {
    const id = data.readUInt16LE(i);
    const length = data.readUInt16LE(i + 2);
    i += 4;
    if (length > data.length - i) break;
    result.set(id, data.subarray(i, i + length));
    i += length;
  }
  return result;
}

function extended(values: Fields) {
  const large = values.get(1);
  let pos = 0;
  return (value: number) => {
    if (value !== max32) return value;
    if (!large || pos + 8 > large.length) invalid('Missing ZIP64 size or offset');
    pos += 8;
    return read64(large, pos - 8);
  };
}

function timestamp(extras: Fields) {
  const ntfs = extras.get(0x000a);
  if (ntfs && ntfs.length >= 16 && ntfs.readUInt16LE(4) === 1 && ntfs.readUInt16LE(6) >= 8) {
    const ticks = (BigInt(ntfs.readUInt32LE(12)) << 32n) | BigInt(ntfs.readUInt32LE(8));
    return new Date(Number(ticks / 10000n) - 11644473600000);
  }
  const time = extras.get(0x5455);
  if (time && time.length >= 5 && time[0] & 1) return new Date(time.readInt32LE(1) * 1000);
  const unix = extras.get(0x5855);
  if (unix && unix.length >= 8) return new Date(unix.readInt32LE(4) * 1000);
}

function dosDate(value: number) {
  return new Date(
    1980 + (value >>> 25),
    ((value >>> 21) & 15) - 1,
    (value >>> 16) & 31,
    (value >>> 11) & 31,
    (value >>> 5) & 63,
    (value & 31) * 2,
  );
}

function label(raw: Buffer, flags: number, unicode?: Buffer) {
  if (unicode && unicode.length >= 5 && unicode[0] === 1 && unicode.readUInt32LE(1) === crc32(raw))
    return unicode.toString('utf8', 5);
  return decode(raw, !!(flags & 0x800));
}

export interface Member {
  header: Header;
  offset: number;
  start: number;
  source: Source;
}

// The central directory owns names and sizes. The local header determines
// only where the data starts. Do not let it redirect a read into the index.
function member(source: Source, data: Buffer, base: number, boundary: number): Member {
  const nameEnd = 46 + data.readUInt16LE(28);
  const extraEnd = nameEnd + data.readUInt16LE(30);
  const nameBuffer = data.subarray(46, nameEnd);
  const commentBuffer = data.subarray(extraEnd);
  const extras = fields(data.subarray(nameEnd, extraEnd));
  const expand = extended(extras);
  const size = expand(data.readUInt32LE(24));
  const compressedSize = expand(data.readUInt32LE(20));
  const offset = expand(data.readUInt32LE(42)) + base;
  if (data.readUInt16LE(34)) unsupported('Multi-disk entry');
  const method = data.readUInt16LE(10);
  const flags = data.readUInt16LE(8);
  const checksum = data.readUInt32LE(16);
  const attributes = data[5] === 3 ? data.readUInt16LE(40) : 0;
  const prefix = read(source, offset, 30);
  if (
    prefix.readUInt32LE(0) !== local ||
    prefix.readUInt16LE(8) !== method ||
    (prefix.readUInt16LE(6) ^ flags) & 9
  )
    invalid('Inconsistent ZIP local header');
  const extraLength = prefix.readUInt16LE(28);
  const extraStart = offset + 30 + prefix.readUInt16LE(26);
  const start = extraStart + extraLength;
  if (start > boundary - compressedSize) invalid('ZIP member exceeds data area');
  const localFields = fields(read(source, extraStart, extraLength));
  if (!(flags & 8)) {
    const localExpand = extended(localFields);
    if (
      prefix.readUInt32LE(14) !== checksum ||
      localExpand(prefix.readUInt32LE(22)) !== size ||
      localExpand(prefix.readUInt32LE(18)) !== compressedSize
    )
      invalid('Inconsistent ZIP sizes or CRC');
  }
  const header: Header = {
    name: label(nameBuffer, flags, extras.get(0x7075)),
    // Node uses the Unicode Path field for names, but decodes the member
    // comment itself. Keep both fields for other ZIP readers on rewrite.
    comment: decode(commentBuffer, !!(flags & 0x800)),
    nameBuffer,
    commentBuffer,
    originalAttributes: {
      madeBy: data.readUInt16LE(4),
      external: data.readUInt32LE(38),
      unicodePath: extras.get(0x7075),
      unicodeComment: extras.get(0x6375),
    },
    mode: attributes & 0o7777,
    symlink: (attributes & 0o170000) === 0o120000,
    modified: timestamp(extras) ?? timestamp(localFields) ?? dosDate(data.readUInt32LE(12)),
    method,
    flags,
    size,
    compressedSize,
    crc32: checksum,
  };
  return { header, offset, start, source };
}

export function directoryOf(source: Source) {
  const { count, offset, base, position, comment } = footer(source);
  function* members() {
    let pos = offset;
    for (let i = 0; i < count; i++) {
      const fixed = read(source, pos, 46);
      if (fixed.readUInt32LE(0) !== central) invalid('Invalid central directory record');
      const length = 46 + fixed.readUInt16LE(28) + fixed.readUInt16LE(30) + fixed.readUInt16LE(32);
      if (length > position - pos) invalid('Truncated central directory');
      yield member(source, read(source, pos, length), base, offset);
      pos += length;
    }
    if (pos !== position) invalid('Invalid central directory length');
  }
  return { offset, comment, members: members() };
}
