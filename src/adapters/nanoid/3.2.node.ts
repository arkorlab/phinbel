import { customRandom as seeded } from './3.3.node.js';

export { customAlphabet, nanoid, random, urlAlphabet } from './3.2.js';

export function customRandom(...args: Parameters<typeof seeded>) {
  const generate = seeded(...args);
  return () => generate();
}
