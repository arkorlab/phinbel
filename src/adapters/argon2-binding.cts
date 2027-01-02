import noble = require('@noble/hashes/argon2.js');

interface Input {
  password: Uint8Array;
  salt: Uint8Array;
  hashLength: number;
  secret?: Uint8Array;
  data?: Uint8Array;
  m: number;
  t: number;
  p: number;
  version: number;
  type: number;
}

const sync = [noble.argon2d, noble.argon2i, noble.argon2id];
const asyncHashes = [noble.argon2dAsync, noble.argon2iAsync, noble.argon2idAsync];

// Share the same implementation for both packages. In particular, never
// decrease the requested memory, iteration count or number of lanes.
function options(input: Input, signal?: AbortSignal | null): noble.ArgonOpts {
  const { m, t, p, version, hashLength, secret, data, type } = input;
  if (!Number.isInteger(type) || type < 0 || type > 2)
    throw new TypeError('Invalid Argon2 algorithm');
  signal?.throwIfAborted();
  return {
    m,
    t,
    p,
    version,
    dkLen: hashLength,
    key: secret,
    personalization: data,
    maxmem: 64 * 1024 * 1024,
    onProgress: signal ? () => signal.throwIfAborted() : undefined,
  };
}
function hashSync(input: Input) {
  const opts = options(input);
  return Buffer.from(sync[input.type](input.password, input.salt, opts));
}
async function hash(input: Input, signal?: AbortSignal | null) {
  const opts = options(input, signal);
  return Buffer.from(await asyncHashes[input.type](input.password, input.salt, opts));
}

export = { hash, hashSync };
