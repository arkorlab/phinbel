import crc from 'crc-32';

import {
  LZMADataError,
  LZMAFormatError,
  LZMAOptionsError,
  LZMAMemoryLimitError,
} from './errors.js';

export const check = { NONE: 0, CRC32: 1, CRC64: 4, SHA256: 10 };
export const preset = { DEFAULT: 6, EXTREME: 0x80000000 };
export const filter = { LZMA2: 33, X86: 4, POWERPC: 5, IA64: 6, ARM: 7, ARMTHUMB: 8, SPARC: 9 };
export const magic = [0xfd, 0x37, 0x7a, 0x58, 0x5a, 0];

export function isXZ(input: Uint8Array | ArrayBuffer) {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  return magic.every((value, i) => bytes[i] === value);
}

// Read indexes backwards, including padding and concatenated XZ streams.
// Validate offsets and CRCs before trusting any sizes from the input.
export function parseFileIndex(input: Uint8Array | ArrayBuffer, memoryLimit?: number) {
  const data = input instanceof Uint8Array ? input : new Uint8Array(input);
  if (!isXZ(data)) throw new LZMAFormatError();
  const view = new DataView(data.buffer, data.byteOffset, data.length);
  const u32 = (at: number) => view.getUint32(at, true);
  const crc32 = (from: number, to: number) => crc.buf(data.subarray(from, to)) >>> 0;
  const info = {
    uncompressedSize: 0,
    compressedSize: data.length,
    streamCount: 0,
    blockCount: 0,
    check: 0,
    memoryUsage: 0,
  };
  let offset = 0;
  function integer(end: number) {
    let value = 0;
    for (let scale = 1; offset < end && scale <= Number.MAX_SAFE_INTEGER; scale *= 128) {
      const byte = data[offset++];
      if (scale > 1 && byte === 0) break;
      value += (byte & 127) * scale;
      if (!Number.isSafeInteger(value)) break;
      if (byte < 128) return value;
    }
    throw new LZMADataError();
  }
  let end = data.length;
  while (end) {
    while (end >= 4 && u32(end - 4) === 0) end -= 4;
    const footer = end - 12;
    if (
      footer < 20 ||
      data[end - 2] !== 89 ||
      data[end - 1] !== 90 ||
      crc32(footer + 4, end - 2) !== u32(footer)
    )
      throw new LZMADataError();
    const size = (u32(footer + 4) + 1) * 4;
    const index = footer - size;
    if (size < 8 || index < 12 || data[index] !== 0 || crc32(index, footer - 4) !== u32(footer - 4))
      throw new LZMADataError();
    const method = data[end - 3];
    if (data[end - 4] || !Object.values(check).includes(method)) throw new LZMAOptionsError();
    if (!info.streamCount) info.check = method;
    offset = index + 1;
    const count = integer(footer - 4);
    const blocks: number[] = [];
    let start = index - 12;
    for (let i = 0; i < count; i++) {
      const length = integer(footer - 4);
      const unpacked = integer(footer - 4);
      const padded = Math.ceil(length / 4) * 4;
      start -= padded;
      info.uncompressedSize += unpacked;
      if (length < 5 || start < 0 || !Number.isSafeInteger(info.uncompressedSize))
        throw new LZMADataError();
      if (memoryLimit !== undefined) blocks.push(padded);
    }
    if (
      footer - 4 - offset > 3 ||
      data.subarray(offset, footer - 4).some(Boolean) ||
      !isXZ(data.subarray(start)) ||
      data[start + 6] !== 0 ||
      data[start + 7] !== method ||
      u32(start + 8) !== crc32(start + 6, start + 8)
    )
      throw new LZMADataError();
    // The JS decoder uses the output as its history. Also honour the XZ
    // dictionary size requested by each LZMA2 filter when a limit was set.
    if (memoryLimit !== undefined) {
      let block = start + 12;
      for (const length of blocks) {
        const header = block + 4 * (data[block] + 1);
        if (header > block + length) throw new LZMADataError();
        const flags = data[block + 1];
        offset = block + 2;
        if (flags & 64) integer(header);
        if (flags & 128) integer(header);
        for (let i = 0; i <= (flags & 3); i++) {
          const id = integer(header);
          const props = integer(header);
          if (offset + props > header - 4) throw new LZMADataError();
          if (id === filter.LZMA2 && props === 1) {
            const p = data[offset];
            const dictionary =
              p === 40 ? 0xffffffff : (2 + (p % 2)) * 2 ** (11 + Math.floor(p / 2));
            if (dictionary > memoryLimit) throw new LZMAMemoryLimitError();
          }
          offset += props;
        }
        block += length;
      }
    }
    info.streamCount++;
    info.blockCount += count;
    info.memoryUsage += size;
    end = start;
  }
  return info;
}
