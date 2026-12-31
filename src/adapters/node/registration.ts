// The small bridge is shared by both node:module facades. No parser,
// compiler or Cloudflare-only import is needed in a bundle without a
// registration package. The lookup itself never closes over request state.
export interface Registered {
  path: string;
  load(): unknown;
}
type Lookup = (base: string | URL, id: string) => Registered | undefined;
let lookup: Lookup | undefined;
export function enableLookup(fn: Lookup) {
  lookup = fn;
}
export function registered(base: string | URL, id: string) {
  if (!lookup || typeof id !== 'string' || !/^(?:\/|\.{1,2}\/)/.test(id)) return;
  return lookup(base, id);
}
