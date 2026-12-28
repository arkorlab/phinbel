// Native conversions keep the least significant bytes, including when the
// input is wider than the destination. Only write inside the provided view.
function write(value: bigint, out: Uint8Array, little: boolean) {
  const size = out.length;
  const hex = BigInt.asUintN(size * 8, value)
    .toString(16)
    .padStart(size * 2, '0');
  for (let i = 0; i < size; i++) {
    out[little ? size - 1 - i : i] = parseInt(hex.slice(2 * i, 2 * i + 2), 16);
  }
}

function read(bytes: Uint8Array, little: boolean) {
  if (bytes.length === 0) return 0n;
  let hex = '';
  for (let i = 0; i < bytes.length; i++) {
    hex += bytes[little ? bytes.length - 1 - i : i].toString(16).padStart(2, '0');
  }
  return BigInt('0x' + hex);
}

const toBigIntBE = (bytes: Uint8Array) => read(bytes, false);
const toBigIntLE = (bytes: Uint8Array) => read(bytes, true);

export = { write, toBigIntBE, toBigIntLE };
