import {
  Bytes,
  central,
  end,
  end64,
  type Header,
  limitError,
  local,
  locator,
  max32,
  write64,
} from './shared.js';

// Local and central headers share the same 26-byte payload. A streaming local
// header reserves both ZIP64 sizes. The actual values follow its data.
function header(h: Header, offset?: number) {
  const directory = offset !== undefined;
  const streaming = !!(h.flags & 8);
  const pending = streaming && !directory;
  const sizes = pending || h.size >= max32 || h.compressedSize >= max32;
  const largeOffset = directory && offset >= max32;
  const zip64 = (sizes ? 16 : 0) + (largeOffset ? 8 : 0);
  const version = h.method === 93 ? 63 : zip64 || streaming ? 45 : 20;
  const name = h.nameBuffer;
  const comment = directory ? h.commentBuffer : undefined;
  const date = h.modified;
  const year = date.getFullYear();
  const seconds = Math.floor(date.getTime() / 1000);
  const unix = seconds >= -0x80000000 && seconds <= 0x7fffffff && date.getTime() % 2000 !== 0;
  const path = h.originalAttributes?.unicodePath;
  const note = directory ? h.originalAttributes?.unicodeComment : undefined;
  const extra =
    (zip64 ? zip64 + 4 : 0) +
    (unix ? 9 : 0) +
    (path ? path.length + 4 : 0) +
    (note ? note.length + 4 : 0);
  if (extra > 0xffff) limitError('ZIP extra fields exceed 65535 bytes');
  const fixed = directory ? 46 : 30;
  const buf = Bytes.alloc(fixed + name.length + extra + (comment?.length ?? 0));
  buf.writeUInt32LE(directory ? central : local, 0);
  if (directory) {
    const dir = h.name.endsWith('/');
    const type = h.symlink ? 0o120000 : dir ? 0o040000 : 0o100000;
    // Host and attributes are a pair. A DOS entry with no Unix mode
    // would become an inaccessible mode-000 file if relabeled as Unix.
    buf.writeUInt16LE(h.originalAttributes?.madeBy ?? 0x300 | version, 4);
    buf.writeUInt16LE(h.commentBuffer.length, 32);
    if (h.originalAttributes) buf.writeUInt32LE(h.originalAttributes.external, 38);
    else {
      buf.writeUInt16LE(dir ? 0x10 : 0, 38);
      buf.writeUInt16LE(type | h.mode, 40);
    }
    buf.writeUInt32LE(largeOffset ? max32 : offset, 42);
  }
  const pos = directory ? 6 : 4;
  buf.writeUInt16LE(version, pos);
  buf.writeUInt16LE(h.flags, pos + 2);
  buf.writeUInt16LE(h.method, pos + 4);
  const time = (date.getHours() << 11) | (date.getMinutes() << 5) | (date.getSeconds() >> 1);
  const day = ((year - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate();
  buf.writeUInt16LE(year < 1980 ? 0 : year > 2107 ? 0xbf7d : time, pos + 6);
  buf.writeUInt16LE(year < 1980 ? 33 : year > 2107 ? 0xff9f : day, pos + 8);
  buf.writeUInt32LE(pending ? 0 : h.crc32, pos + 10);
  buf.writeUInt32LE(sizes ? max32 : h.compressedSize, pos + 14);
  buf.writeUInt32LE(sizes ? max32 : h.size, pos + 18);
  buf.writeUInt16LE(name.length, pos + 22);
  buf.writeUInt16LE(extra, pos + 24);
  buf.set(name, fixed);
  let at = fixed + name.length;
  if (zip64) {
    buf.writeUInt16LE(1, at);
    buf.writeUInt16LE(zip64, at + 2);
    at += 4;
    if (sizes) {
      if (!pending) {
        write64(buf, h.size, at);
        write64(buf, h.compressedSize, at + 8);
      }
      at += 16;
    }
    if (largeOffset) {
      write64(buf, offset, at);
      at += 8;
    }
  }
  if (unix) {
    // Extended timestamp (0x5455), mtime only.
    buf.writeUInt32LE(0x00055455, at);
    buf[at + 4] = 1;
    buf.writeInt32LE(seconds, at + 5);
    at += 9;
  }
  function append(id: number, data: Buffer) {
    buf.writeUInt16LE(id, at);
    buf.writeUInt16LE(data.length, at + 2);
    buf.set(data, at + 4);
    at += 4 + data.length;
  }
  if (path) append(0x7075, path);
  if (note) append(0x6375, note);
  if (comment) buf.set(comment, fixed + name.length + extra);
  return buf;
}

export function localHeader(h: Header) {
  return header(h);
}

export function descriptor(h: Header) {
  const data = Bytes.alloc(24);
  data.writeUInt32LE(0x08074b50, 0);
  data.writeUInt32LE(h.crc32, 4);
  write64(data, h.compressedSize, 8);
  write64(data, h.size, 16);
  return data;
}

export interface IndexEntry {
  header: Header;
  offset: number;
}

export function* directory(entries: Iterable<IndexEntry>, offset: number, comment: Buffer) {
  let length = 0;
  let count = 0;
  for (const entry of entries) {
    const record = header(entry.header, entry.offset);
    length += record.length;
    count++;
    yield record;
  }
  if (!Number.isSafeInteger(offset + length)) limitError('Archive offset exceeds safe range', true);
  if (offset >= max32 || length >= max32 || count >= 0xffff) {
    const record = Bytes.alloc(56);
    record.writeUInt32LE(end64, 0);
    write64(record, 44, 4);
    record.writeUInt16LE(0x032d, 12);
    record.writeUInt16LE(45, 14);
    write64(record, count, 24);
    write64(record, count, 32);
    write64(record, length, 40);
    write64(record, offset, 48);
    yield record;
    const pointer = Bytes.alloc(20);
    pointer.writeUInt32LE(locator, 0);
    write64(pointer, offset + length, 8);
    pointer.writeUInt32LE(1, 16);
    yield pointer;
  }
  const footer = Bytes.alloc(22 + comment.length);
  footer.writeUInt32LE(end, 0);
  footer.writeUInt16LE(Math.min(count, 0xffff), 8);
  footer.writeUInt16LE(Math.min(count, 0xffff), 10);
  footer.writeUInt32LE(Math.min(length, max32), 12);
  footer.writeUInt32LE(Math.min(offset, max32), 16);
  footer.writeUInt16LE(comment.length, 20);
  footer.set(comment, 22);
  yield footer;
}
