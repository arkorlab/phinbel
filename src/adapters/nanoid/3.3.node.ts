import type { customRandom as seeded } from './web.js';

export { customAlphabet, nanoid, random, urlAlphabet } from './web.js';

// The Node entry uses ceil, whereas Nano ID's Web Crypto entry always
// adds one to the integer part. An extra byte changes deterministic IDs
// because each batch is read backwards.
export function customRandom(alphabet: string, size: number, source: Parameters<typeof seeded>[2]) {
  const bits = Math.max(1, Math.ceil(Math.log2(alphabet.length)));
  const mask = 2 ** bits - 1;
  const batch = Math.ceil((1.6 * mask * size) / alphabet.length);
  return (length = size) => {
    if (length <= 0) return '';
    if (!Number.isSafeInteger(length) || !Number.isSafeInteger(batch) || batch < 1)
      throw new RangeError('Invalid Nano ID size or alphabet');
    let id = '';
    while (id.length < length) {
      const bytes = source(batch);
      for (let i = batch - 1; i >= 0 && id.length < length; i--) {
        const index = bytes[i] & mask;
        if (index < alphabet.length) id += alphabet[index];
      }
    }
    return id;
  };
}
