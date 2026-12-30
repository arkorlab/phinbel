import csprng = require('../csprng.cjs');

function secureRandom(size: number, options?: { type: string }) {
  const type = options ? options.type : 'Array';
  const bytes = csprng.random(size);
  switch (type) {
    case 'Array':
      return Array.from(bytes);
    case 'Buffer':
      return bytes;
    case 'Uint8Array':
      return new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.length);
    default:
      throw new Error(type + ' is unsupported.');
  }
}

secureRandom.randomArray = (size: number) => secureRandom(size);
secureRandom.randomBuffer = csprng.random;
secureRandom.randomUint8Array = (size: number) => secureRandom(size, { type: 'Uint8Array' });

export = secureRandom;
