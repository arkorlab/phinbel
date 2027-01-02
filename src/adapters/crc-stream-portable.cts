import bind = require('./crc-stream-api.cjs');
import stream = require('./zlib/stream.js');

export = bind(stream.Writable);
