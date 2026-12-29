import codec = require('./base64url.cjs');

export = {
  escape: codec.fromBase64,
  unescape: codec.toBase64,
  encode: codec.encode,
  decode: codec.decode,
};
