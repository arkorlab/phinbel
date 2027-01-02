import crc = require('./crc.cjs');

function bind(Writable: typeof import('node:stream').Writable) {
  function fromStream(source: NodeJS.ReadableStream, seed?: number | null) {
    if (seed != null && typeof seed !== 'number')
      throw new TypeError('Expected a numeric initial state');
    const sink = Object.assign(
      new Writable({
        write(chunk, _encoding, done) {
          sink.crc = crc.crc32c(chunk, sink.crc);
          done();
        },
      }),
      { crc: seed ?? 0 },
    );
    return source.pipe(sink);
  }

  return { calculate, fromStream };
}

// The native calculate binding distinguishes a missing seed from an
// explicitly supplied undefined. The stream constructor accepts both.
function calculate(input: string | Uint8Array, seed?: number) {
  if (arguments.length === 0) return 0;
  if (arguments.length > 2) throw new TypeError('Invalid number of arguments!');
  if (arguments.length === 2 && typeof seed !== 'number')
    throw new TypeError('Initial CRC-32C is not an integer!');
  return crc.crc32c(input, seed);
}

export = bind;
