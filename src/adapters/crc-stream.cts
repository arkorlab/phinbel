import bind = require('./crc-stream-api.cjs');
import stream = require('./node/native-stream.js');

export = bind(stream.Writable);
