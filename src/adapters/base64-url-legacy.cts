import codec = require('./base64url.cjs');
import fromString = require('./from-string.cjs');

// base64-url pads the string directly, including non-ASCII characters.
function unescape(input: string | Buffer) {
  const padding = (4 - (input.length % 4)) % 4;
  return (input + '='.repeat(padding)).replaceAll('-', '+').replaceAll('_', '/');
}

function decode(input: string | Buffer, encoding?: BufferEncoding) {
  return fromString(unescape(input), 'base64').toString(encoding || 'utf8');
}

export = {
  escape: codec.fromBase64,
  unescape,
  encode: codec.encode,
  decode,
};
