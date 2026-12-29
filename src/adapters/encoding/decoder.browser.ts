// A default TextDecoder consumes a leading UTF-8 byte order mark.
const decoder = new TextDecoder();

export function toUtf8(input: Uint8Array) {
  return decoder.decode(input);
}
