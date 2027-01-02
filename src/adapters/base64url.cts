import Bytes = require('./buffer.cjs');
import fromString = require('./from-string.cjs');

function fromBase64(input: string) {
  return input.replaceAll('=', '').replaceAll('+', '-').replaceAll('/', '_');
}

function toBase64(input: string | Buffer) {
  let text = input.toString();
  const size = Math.ceil(text.length / 4) * 4;
  if (size !== text.length && /[^\x00-\x7f]/.test(text)) {
    // base64url writes UTF-8 bytes, then starts padding at the JS string
    // length. Even a partial multibyte sequence must round-trip like that.
    const padded = Bytes.alloc(size);
    padded.write(text);
    padded.fill(0x3d, text.length);
    text = padded.toString();
  } else {
    text = text.padEnd(size, '=');
  }
  return text.replaceAll('-', '+').replaceAll('_', '/');
}

function encode(input: string | Uint8Array, encoding: BufferEncoding = 'utf8') {
  if (Bytes.isBuffer(input)) return fromBase64(input.toString('base64'));
  const bytes = typeof input === 'string' ? fromString(input, encoding) : Bytes.from(input);
  return fromBase64(bytes.toString('base64'));
}

function toBuffer(input: string | Buffer) {
  return fromString(toBase64(input), 'base64');
}

function decode(input: string | Buffer, encoding: BufferEncoding = 'utf8') {
  const bytes = toBuffer(input);
  return bytes.toString(encoding);
}

export = Object.assign(encode, { encode, decode, fromBase64, toBase64, toBuffer, default: encode });
