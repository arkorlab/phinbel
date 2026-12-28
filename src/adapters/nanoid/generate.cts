import base64 = require('base64-js');

// The callable releases used 64 URL-safe symbols. Each output character
// takes six random bits. Discard the partial final character and padding.
function generate(length: number, symbol: '~' | '-') {
  if (!Number.isSafeInteger(length) || length < 1) throw new RangeError('Invalid ID length');
  const bytes = new Uint8Array(Math.ceil((6 * length) / 8));
  for (let offset = 0; offset < bytes.length; offset += 65536) {
    crypto.getRandomValues(bytes.subarray(offset, offset + 65536));
  }
  return base64.fromByteArray(bytes).slice(0, length).replaceAll('/', '_').replaceAll('+', symbol);
}

export = generate;
