import { Buffer } from 'node:buffer';
import { fileURLToPath } from 'node:url';

import { invalid } from '../validation.js';
import { invalidValue } from './common.js';

export type Prefix = string | Uint8Array | URL;
export type Options = BufferEncoding | 'buffer' | { encoding?: BufferEncoding | 'buffer' } | null;

const alphabet = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';

function suffix() {
  let value = '';
  const bytes = new Uint8Array(8);
  while (value.length < 6) {
    crypto.getRandomValues(bytes);
    for (const byte of bytes) {
      // Discard the incomplete final group to keep every character equiprobable.
      if (byte < 248) value += alphabet[byte % alphabet.length];
      if (value.length === 6) break;
    }
  }
  return value;
}

// Validate before any open (and synchronously for the callback API). Convert
// only the reported name to the requested encoding, never the filesystem path.
export function template(prefix: Prefix, options?: Options) {
  if (options != null && typeof options !== 'string' && typeof options !== 'object')
    throw invalid('options must be a string or object');
  const encoding = (typeof options === 'string' ? options : options?.encoding) || 'utf8';
  if (encoding !== 'buffer' && !Buffer.isEncoding(encoding)) throw invalidValue('encoding');
  if (prefix instanceof URL) prefix = fileURLToPath(prefix);
  if (typeof prefix !== 'string' && !(prefix instanceof Uint8Array))
    throw invalid('prefix must be a string, Buffer or URL');
  const buffer = Buffer.isBuffer(prefix) || encoding === 'buffer';
  const base = Buffer.from(prefix);
  if (base.includes(0)) throw invalidValue('prefix');

  let attempts = 0;
  return {
    next() {
      const name = Buffer.concat([base, Buffer.from(suffix())]);
      return { name, path: buffer ? name : name.toString(encoding) };
    },
    retry(error: unknown) {
      return (error as NodeJS.ErrnoException)?.code === 'EEXIST' && ++attempts < 128;
    },
  };
}
