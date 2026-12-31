// RFC 8878 sections 3.1.1 and 3.1.2. zstdify accepts multiple frames
// but rejects any non-frame suffix. Walk block lengths, never search for
// magic bytes in compressed data. Leave malformed or truncated frames in
// the input so that the decoder still validates them and their checksums.
export function zstdEnd(input: Uint8Array) {
  const view = new DataView(input.buffer, input.byteOffset, input.byteLength);
  let offset = 0;
  while (offset + 4 <= input.length) {
    const magic = view.getUint32(offset, true);
    if ((magic & 0xfffffff0) === 0x184d2a50) {
      if (offset + 8 > input.length) return input.length;
      offset += 8 + view.getUint32(offset + 4, true);
      continue;
    }
    if (magic !== 0xfd2fb528) break;
    if (offset + 5 > input.length) return input.length;
    const descriptor = input[offset + 4];
    const single = (descriptor & 0x20) !== 0;
    const dictionary = [0, 1, 2, 4][descriptor & 3];
    const size = [single ? 1 : 0, 2, 4, 8][descriptor >>> 6];
    offset += 5 + (single ? 0 : 1) + dictionary + size;
    let block;
    do {
      if (offset + 3 > input.length) return input.length;
      block = view.getUint16(offset, true) | (input[offset + 2] << 16);
      const rle = (block & 6) === 2;
      offset += 3 + (rle ? 1 : block >>> 3);
    } while (!(block & 1));
    if (descriptor & 4) offset += 4;
  }
  return Math.min(offset || input.length, input.length);
}

// The native decoder consumes a possible next magic number as lookahead.
export function partialMagic(bytes: Uint8Array) {
  if (bytes.length >= 4) return false;
  const magic = (bytes[0] & 0xf0) === 0x50 ? [bytes[0], 0x2a, 0x4d] : [0x28, 0xb5, 0x2f];
  return bytes.every((value, i) => value === magic[i]);
}
