import stream = require('node:stream');
import crc = require('./crc.cjs');

function fromStream(source: NodeJS.ReadableStream, seed?: number | null) {
  if (seed != null && typeof seed !== 'number')
    throw new TypeError('Expected a numeric initial state');
  const sink = Object.assign(
    new stream.Writable({
      write(chunk, _encoding, done) {
        sink.crc = crc.crc32c(chunk, sink.crc);
        done();
      },
    }),
    { crc: seed ?? 0 },
  );
  return source.pipe(sink);
}

const calculate = crc.crc32c;

export = { calculate, fromStream };
