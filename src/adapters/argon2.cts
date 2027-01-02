import crypto = require('node:crypto');
const { randomBytes, timingSafeEqual } = crypto;
import binding = require('./argon2-binding.cjs');

type Bytes = string | Uint8Array;
type Options = {
  algorithm?: number;
  version?: number;
  memoryCost?: number;
  timeCost?: number;
  parallelism?: number;
  outputLen?: number;
  salt?: Uint8Array;
  secret?: Uint8Array;
};
interface RecordFields {
  id: string;
  version: number;
  params: { m: number; t: number; p: number };
  salt: Buffer;
  hash: Buffer;
}
const phc: {
  serialize(value: RecordFields): string;
  deserialize(value: string): RecordFields;
} = require('@phc/format');
const Algorithm = Object.freeze({ Argon2d: 0, Argon2i: 1, Argon2id: 2 });
const Version = Object.freeze({ V0x10: 0, V0x13: 1 });
const algorithms = ['argon2d', 'argon2i', 'argon2id'];
const versions = [16, 19];

function input(password: Bytes, options?: Options | null) {
  const opts = options ?? {};
  const version = versions[opts.version ?? Version.V0x13];
  if (!version) throw new RangeError('Unsupported Argon2 version');
  return {
    password: Buffer.from(password),
    salt: opts.salt == null ? randomBytes(16) : Buffer.from(opts.salt),
    hashLength: opts.outputLen ?? 32,
    type: opts.algorithm ?? Algorithm.Argon2id,
    version,
    m: opts.memoryCost ?? 19456,
    t: opts.timeCost ?? 2,
    p: opts.parallelism ?? 1,
    secret: opts.secret,
  };
}

function encode({ type, version, m, t, p, salt }: ReturnType<typeof input>, hash: Buffer) {
  return phc.serialize({ id: algorithms[type], version, params: { m, t, p }, salt, hash });
}
function decode(hashed: Bytes) {
  const {
    id,
    version = 16,
    params,
    salt,
    hash,
  } = phc.deserialize(Buffer.from(hashed).toString('utf8'));
  const algorithm = algorithms.indexOf(id);
  const v = versions.indexOf(version);
  if (algorithm < 0 || v < 0 || !params || !hash || !salt) throw new Error('Invalid Argon2 digest');
  const options = {
    algorithm,
    version: v,
    memoryCost: Number(params.m),
    timeCost: Number(params.t),
    parallelism: Number(params.p),
    outputLen: hash.length,
    saltLen: salt.length,
  };
  return { options, salt, hash };
}
function parseOptions(hashed: Bytes) {
  return decode(hashed).options;
}

function hashRawSync(password: Bytes, options?: Options | null) {
  return binding.hashSync(input(password, options));
}
function hashSync(password: Bytes, options?: Options | null) {
  const params = input(password, options);
  return encode(params, binding.hashSync(params));
}
async function hashRaw(password: Bytes, options?: Options | null, signal?: AbortSignal | null) {
  signal?.throwIfAborted();
  return binding.hash(input(password, options), signal);
}
async function hash(password: Bytes, options?: Options | null, signal?: AbortSignal | null) {
  signal?.throwIfAborted();
  const params = input(password, options);
  return encode(params, await binding.hash(params, signal));
}
function verifySync(hashed: Bytes, password: Bytes, options?: Options | null) {
  const value = decode(hashed);
  const computed = hashRawSync(password, {
    ...value.options,
    salt: value.salt,
    secret: options?.secret,
  });
  return timingSafeEqual(value.hash, computed);
}
async function verify(
  hashed: Bytes,
  password: Bytes,
  options?: Options | null,
  signal?: AbortSignal | null,
) {
  signal?.throwIfAborted();
  const value = decode(hashed);
  const computed = await hashRaw(
    password,
    { ...value.options, salt: value.salt, secret: options?.secret },
    signal,
  );
  return timingSafeEqual(value.hash, computed);
}

export = {
  Algorithm,
  Version,
  hash,
  hashSync,
  hashRaw,
  hashRawSync,
  verify,
  verifySync,
  parseOptions,
};
