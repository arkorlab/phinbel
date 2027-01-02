import Bytes = require('./buffer.cjs');

// Node 24 and some Worker runtimes interpret the low byte of a UTF-16 code
// unit as a digit or padding. Normalize only adapter-owned conversions, after
// any package-specific padding. Keep native Buffer objects and methods intact.
function fromString(input: string, encoding?: BufferEncoding) {
  if (globalThis.Buffer && typeof input === 'string' && typeof encoding === 'string') {
    switch (encoding.toLowerCase()) {
      case 'base64':
      case 'base64url':
        input = input.replace(/[^\x00-\x7f]/g, '');
        break;
      case 'hex': {
        const end = input.search(/[^\x00-\x7f]/);
        if (end >= 0) input = input.slice(0, end);
        break;
      }
    }
  }
  return Bytes.from(input, encoding);
}

export = fromString;
