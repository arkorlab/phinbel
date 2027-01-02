import fromString = require('./from-string.cjs');

// The Node entry accepts unpadded Base64 and the URL alphabet.
function atob(input: string) {
  return fromString(input, 'base64').toString('latin1');
}
atob.atob = atob;

export = atob;
