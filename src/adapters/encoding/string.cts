import Bytes = require('../buffer.cjs');

// Both Buffer implementations accept the URL alphabet in Base64 input,
// but the local shim doesn't recognize the base64url encoding name.
function fromString(value: string, encoding?: BufferEncoding) {
  return Bytes.from(value, encoding === 'base64url' ? 'base64' : encoding);
}

export = fromString;
