import noble = require('@noble/ciphers/_poly1305.js');

// ssh2 reads a single 16-byte result immediately after each synchronous call.
// Keep that ABI for both the module (1.0) and factory (1.1+) releases.
function create() {
  const HEAPU8 = new Uint8Array(16);
  return {
    HEAPU8,
    _malloc(size: number) {
      if (size !== HEAPU8.length) throw new RangeError('Unexpected ssh2 tag size');
      return 0;
    },
    cwrap(name: string) {
      if (name !== 'poly1305_auth') throw new Error('Unexpected ssh2 export: ' + name);
      return (
        offset: number,
        header: Uint8Array,
        headerLength: number,
        payload: Uint8Array,
        length: number,
        key: Uint8Array,
      ) => {
        const mac = new noble.Poly1305(key);
        mac.update(header.subarray(0, headerLength));
        mac.update(payload.subarray(0, length));
        HEAPU8.set(mac.digest(), offset);
      };
    },
  };
}

export = Object.assign(create, create());
