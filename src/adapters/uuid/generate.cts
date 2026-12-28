import uuid = require('uuid');

type Output = Uint8Array | number[];
type TimeOptions = Pick<uuid.Version1Options, 'clockseq' | 'msecs' | 'nsecs'> & { node?: Output };

// Older releases also accepted ordinary arrays and returned the caller's
// exact object. The current generator accepts only typed array destinations.
function write(bytes: Uint8Array, out: Output, offset: number) {
  for (let i = 0; i < bytes.length; i++) out[offset + i] = bytes[i];
  return out;
}

function create(binary: () => Output = () => []) {
  let seed: Uint8Array | undefined;
  let sequence: number | undefined;
  let lastTime = 0;
  let lastTick = 0;

  // uuid 1–3 maintain a clock even when options are supplied. Modern
  // uuid disables its internal clock in that case. Keep the legacy state
  // per generator and obtain entropy only during a Worker request.
  function v1(options?: TimeOptions | null, out?: Output, offset = 0) {
    const msecs = options?.msecs ?? Date.now();
    const nsecs = options?.nsecs ?? (lastTime === msecs ? lastTick + 1 : 0);
    if (nsecs >= 10000) throw new Error("uuid.v1(): Can't create more than 10M uuids/sec");
    let clockseq = options?.clockseq ?? sequence;
    if (!options?.node || clockseq === undefined) {
      seed ??= crypto.getRandomValues(new Uint8Array(16));
      clockseq ??= ((seed[6] << 8) | seed[7]) & 0x3fff;
    }
    const regressed = msecs < lastTime || (msecs === lastTime && nsecs < lastTick);
    if (regressed && options?.clockseq === undefined) clockseq = (clockseq + 1) & 0x3fff;
    sequence = clockseq;
    lastTime = msecs;
    lastTick = nsecs;
    const params = {
      msecs,
      nsecs,
      clockseq,
      // uuid always requests 16 bytes, but reads none when node and
      // clockseq are specified. Avoid a random call during module setup.
      random: seed ?? new Uint8Array(16),
      node: options?.node && Uint8Array.from(options.node),
    };
    return out ? write(uuid.v1(params, new Uint8Array(16)), out, offset) : uuid.v1(params);
  }

  function v4(input?: uuid.Version4Options | string | null, out?: Output, offset = 0) {
    if (typeof input === 'string') {
      out = input === 'binary' ? binary() : undefined;
      input = undefined;
    }
    const options = input ?? undefined;
    return out ? write(uuid.v4(options, new Uint8Array(16)), out, offset) : uuid.v4(options);
  }

  return Object.assign(v4, { v1, v4 });
}

export = create;
