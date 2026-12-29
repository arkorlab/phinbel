import Bytes = require('./buffer.cjs');
import fromString = require('./encoding/string.cjs');

function fromBase64(input: string) {
  return input.replaceAll('=', '').replaceAll('+', '-').replaceAll('/', '_');
}

function toBase64(input: string | Buffer) {
  const text = input.toString().replaceAll('-', '+').replaceAll('_', '/');
  return text.padEnd(Math.ceil(text.length / 4) * 4, '=');
}

function encode(input: string | Uint8Array, encoding: BufferEncoding = 'utf8') {
  if (Bytes.isBuffer(input)) return fromBase64(input.toString('base64'));
  const bytes = typeof input === 'string' ? fromString(input, encoding) : Bytes.from(input);
  return fromBase64(bytes.toString('base64'));
}

function toBuffer(input: string | Buffer) {
  return Bytes.from(toBase64(input), 'base64');
}

function decode(input: string | Buffer, encoding: BufferEncoding = 'utf8') {
  const bytes = toBuffer(input);
  return encoding === 'base64url' ? encode(bytes) : bytes.toString(encoding);
}

export = Object.assign(encode, { encode, decode, fromBase64, toBase64, toBuffer, default: encode });
