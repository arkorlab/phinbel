import * as hashes from 'pure-xxhash';

type Input = string | Uint8Array;

export function xxh32(input: Input, seed?: number | null) {
  return hashes.xxh32(input, seed ?? 0);
}

export function xxh64(input: Input, seed?: bigint | null) {
  return hashes.xxh64(input, seed ?? 0n);
}

export class Xxh32 {
  private state: hashes.Xxh32State;
  constructor(seed?: number | null) {
    this.state = hashes.xxh32Create(seed ?? 0);
  }
  update(input: Input) {
    this.state = hashes.xxh32Update(this.state, input);
    return this;
  }
  digest() {
    return hashes.xxh32Digest(this.state);
  }
  reset(seed?: number | null) {
    this.state = hashes.xxh32Create(seed ?? 0);
  }
}

export class Xxh64 {
  private state: hashes.Xxh64State;
  constructor(seed?: bigint | null) {
    this.state = hashes.xxh64Create(seed ?? 0n);
  }
  update(input: Input) {
    this.state = hashes.xxh64Update(this.state, input);
    return this;
  }
  digest() {
    return hashes.xxh64Digest(this.state);
  }
  reset(seed?: bigint | null) {
    this.state = hashes.xxh64Create(seed ?? 0n);
  }
}

class Xxh3 {
  private state: hashes.Xxh3State;
  private constructor(private readonly initial: bigint | hashes.Xxh3Secret) {
    this.state = hashes.xxh3Create(initial);
  }
  static withSeed(seed?: bigint | null) {
    return new Xxh3(seed ?? 0n);
  }
  static withSecret(secret: Uint8Array) {
    if (secret.length !== 192) throw new RangeError('Streaming XXH3 requires a 192-byte secret');
    return new Xxh3(hashes.xxh3Secret(secret));
  }
  update(input: Input) {
    this.state = hashes.xxh3Update(this.state, input);
    return this;
  }
  digest() {
    return hashes.xxh3Digest(this.state);
  }
  // XXH3 preserves its original parameters across reset, unlike XXH32/64.
  reset() {
    this.state = hashes.xxh3Create(this.initial);
  }
}

export const xxh3 = {
  Xxh3,
  xxh64: (input: Input, seed?: bigint | null) => hashes.xxh3(input, seed ?? 0n),
  xxh128: (input: Input, seed?: bigint | null) => hashes.xxh128(input, seed ?? 0n),
  xxh64WithSecret: (input: Input, secret: Uint8Array) =>
    hashes.xxh3(input, hashes.xxh3Secret(secret)),
  xxh128WithSecret: (input: Input, secret: Uint8Array) =>
    hashes.xxh128(input, hashes.xxh3Secret(secret)),
};

export default { xxh32, xxh64, Xxh32, Xxh64, xxh3 };
