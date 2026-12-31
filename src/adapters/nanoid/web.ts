// Bundle the pinned browser entry at build time. Resolving 'nanoid' from
// an adapter at runtime can select the Node entry and recurse into itself.
export { customAlphabet, customRandom, nanoid, random, urlAlphabet } from 'nanoid';
