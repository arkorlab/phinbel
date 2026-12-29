import bytes from './bigint-bytes.cjs';

// bigint-buffer2 uses two's complement, including negative values wider
// than the destination. Its browser API accepts and returns typed arrays.
export const { toBigIntLE, toBigIntBE } = bytes;
export const toBigIntLESigned = (input: Uint8Array) =>
  BigInt.asIntN(input.length * 8, toBigIntLE(input));
export const toBigIntBESigned = (input: Uint8Array) =>
  BigInt.asIntN(input.length * 8, toBigIntBE(input));
export const toBufferLEInto = (value: bigint, out: Uint8Array) => bytes.write(value, out, true);
export const toBufferBEInto = (value: bigint, out: Uint8Array) => bytes.write(value, out, false);

export function toBufferLE(value: bigint, width: number) {
  const out = new Uint8Array(Math.max(0, width));
  toBufferLEInto(value, out);
  return out;
}

export function toBufferBE(value: bigint, width: number) {
  const out = new Uint8Array(Math.max(0, width));
  toBufferBEInto(value, out);
  return out;
}

export const fallback = {
  toBigIntBE,
  toBigIntLE,
  toBigIntBESigned,
  toBigIntLESigned,
  toBufferBE,
  toBufferLE,
  toBufferBEInto,
  toBufferLEInto,
};

export async function initNative() {}
export function getImplementation() {
  return 'js';
}
export async function setImplementation(implementation: string) {
  if (implementation === 'native') throw new Error('Native implementation not available');
  if (implementation !== 'js') throw new Error('Unknown implementation: ' + implementation);
}

export default { ...fallback, initNative, getImplementation, setImplementation };
