import Bytes = require('./buffer.cjs');

// The Node entry accepts unpadded Base64 and the URL alphabet.
function atob(input: string) {
  return Bytes.from(input, 'base64').toString('latin1');
}
atob.atob = atob;

export = atob;
