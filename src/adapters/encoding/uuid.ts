// @smithy/uuid's v4 takes no options. Request randomness only when called.
export function v4() {
  return crypto.randomUUID();
}
