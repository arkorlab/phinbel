// Use the published wrappers for argument validation, promises, callbacks
// and cancellation. Only their private native binding changes.
const bcrypt: typeof import('bcryptjs') = require('./portable/bcrypt-bytes.cjs');
type Bytes = string | Uint8Array;
const DEFAULT_COST = 12;

function invalid(message: string): never {
  throw Object.assign(new RangeError(message), { code: 'ERR_OUT_OF_RANGE' });
}

function password(input: Bytes, rejectLong = false) {
  const bytes = typeof input === 'string' ? new TextEncoder().encode(input) : input;
  if (rejectLong && bytes.length > 72) invalid('password exceeds 72 bytes');
  // Pass bytes one-to-one, including zero bytes and non-UTF8 Buffers.
  return String.fromCharCode(...bytes.subarray(0, 72));
}

function salt(minor: string, cost: number, bytes: Uint8Array) {
  const rounds = Math.min(31, Math.max(4, Math.trunc(cost)));
  return (
    '$2' + minor + '$' + String(rounds).padStart(2, '0') + '$' + bcrypt.encodeBase64(bytes, 16)
  );
}

function genSaltSync(cost: number, version = '2b') {
  return salt(version[1], cost, crypto.getRandomValues(new Uint8Array(16)));
}

function hashSalt(cost?: number, supplied?: Bytes, version = '2b') {
  if (typeof supplied === 'string') {
    if (!/^\$2[aby]\$(0[4-9]|[12]\d|3[01])\$[./A-Za-z0-9]{21}[.Oeu]$/.test(supplied))
      invalid('Expected a canonical encoded bcrypt salt');
    return supplied;
  }
  return supplied
    ? salt(version[1], cost ?? DEFAULT_COST, supplied)
    : genSaltSync(cost ?? DEFAULT_COST, version);
}

function stored(hash: Bytes) {
  const text = typeof hash === 'string' ? hash : new TextDecoder().decode(hash);
  // The node-rs verifier accepts the older +4 spelling, but creation does
  // not. Check both Base64 fields including their unused trailing bits.
  if (!/^\$2[abxy]\$([0+][4-9]|[12]\d|3[01])\$[./A-Za-z0-9]{53}$/.test(text)) return;
  const salt = text.slice(7, 29);
  const digest = text.slice(29);
  if (
    bcrypt.encodeBase64(bcrypt.decodeBase64(salt, 16), 16) !== salt ||
    bcrypt.encodeBase64(bcrypt.decodeBase64(digest, 23), 23) !== digest
  )
    return;
  return text.replace('$+', '$0');
}

function parseOptions(hash: Bytes) {
  const text = stored(hash);
  if (!text) invalid('Invalid bcrypt hash');
  return { version: text.slice(1, 3), cost: Number(text.slice(4, 6)) };
}

function verifySync(input: Bytes, hash: Bytes) {
  const text = stored(hash);
  return !!text && bcrypt.compareSync(password(input), text.replace(/^\$2x/, '$2b'));
}

async function verify(input: Bytes, hash: Bytes) {
  const text = stored(hash);
  return !!text && bcrypt.compare(password(input), text.replace(/^\$2x/, '$2b'));
}

function hashSync(
  input: Bytes,
  cost?: number,
  supplied?: Bytes,
  version?: string,
  rejectLong?: boolean,
) {
  return bcrypt.hashSync(password(input, rejectLong), hashSalt(cost, supplied, version));
}

async function hash(
  input: Bytes,
  cost?: number,
  supplied?: Bytes,
  version?: string,
  rejectLong?: boolean,
) {
  return bcrypt.hash(password(input, rejectLong), hashSalt(cost, supplied, version));
}

type Callback<T> = (error: Error | null, value?: T) => void;

function gen_salt(minor: string, cost: number, bytes: Uint8Array, callback: Callback<string>) {
  callback(null, salt(minor, cost, bytes));
}

function encrypt_sync(input: Bytes, value: string) {
  return bcrypt.hashSync(password(input), value);
}

function encrypt(input: Bytes, value: string, callback: Callback<string>) {
  bcrypt.hash(password(input), value).then(
    (result) => callback(null, result),
    (error) => callback(error),
  );
}

// bcrypt's native binding accepts only 2a and 2b. It returns false for
// malformed stored hashes instead of reporting a salt error.
function compare_sync(input: Bytes, value: string) {
  return /^\$2[ab]\$\d/.test(value) && verifySync(input, value);
}

function compare(input: Bytes, value: string, callback: Callback<boolean>) {
  const result = /^\$2[ab]\$\d/.test(value) ? verify(input, value) : Promise.resolve(false);
  result.then(
    (matched) => callback(null, matched),
    (error) => callback(error),
  );
}

function get_rounds(value: string) {
  const rounds = bcrypt.getRounds(value);
  if (!Number.isFinite(rounds)) throw new Error('invalid hash provided');
  return rounds;
}

export = {
  gen_salt_sync: salt,
  gen_salt,
  encrypt,
  encrypt_sync,
  compare,
  compare_sync,
  get_rounds,
  BCRYPT_API_VERSION: 2,
  DEFAULT_COST,
  genSaltSync,
  genSalt: async (cost: number, version?: string) => genSaltSync(cost, version),
  hashSync,
  hash,
  verifySync,
  verify,
  parseOptions,
};
