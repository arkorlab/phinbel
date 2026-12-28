import BufferClass = require('./buffer.cjs');
import codec = require('./codec.cjs');
import create = require('./generate.cjs');

// 1.4.2 explicitly maps BufferClass to Array for browser builds.
export = Object.assign(
  create(() => ('alloc' in BufferClass ? BufferClass.alloc(16) : [])),
  codec,
  { BufferClass },
);
