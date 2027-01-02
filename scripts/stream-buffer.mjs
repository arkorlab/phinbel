import { Buffer as portable } from 'phinbel-buffer';

// Keep the stream and its consumers on the same Buffer implementation.
// readable-stream converts every chunk that fails its instanceof check.
export const Buffer = globalThis.Buffer ?? portable;
