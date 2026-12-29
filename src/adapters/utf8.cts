// The native 1.x API puts the validator on a constructor. Its JS fallback
// ignores the input entirely, so selecting that file would silently accept
// malformed WebSocket text frames.
class Validation {
  static isValidUTF8(bytes: Uint8Array) {
    if (!(bytes instanceof Uint8Array)) throw new TypeError('Expected a byte buffer');
    try {
      new TextDecoder('utf-8', { fatal: true }).decode(bytes);
      return true;
    } catch {
      return false;
    }
  }
}

export = { Validation };
