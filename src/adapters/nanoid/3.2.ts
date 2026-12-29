import { customAlphabet as alphabet, customRandom as seeded } from 'nanoid';

export { nanoid, random, urlAlphabet } from 'nanoid';

// Before 3.3, generators always used the size supplied to the factory.
// Keep random byte generation and alphabet sampling in Phinbel’s pinned Nano ID.
export function customAlphabet(...args: Parameters<typeof alphabet>) {
  const generate = alphabet(...args);
  return () => generate();
}

export function customRandom(...args: Parameters<typeof seeded>) {
  const generate = seeded(...args);
  return () => generate();
}
