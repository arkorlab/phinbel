// A build without a target hint can run on either plain Workers or
// nodejs_compat. Next.js Edge exposes a throwing getBuiltinModule stub.
export function builtin(name: 'node:buffer'): typeof import('node:buffer') | undefined;
export function builtin(name: 'node:stream'): typeof import('node:stream') | undefined;
export function builtin(name: 'node:events'): typeof import('node:events') | undefined;
export function builtin(name: 'node:stream/web'): typeof import('node:stream/web') | undefined;
export function builtin(name: string) {
  try {
    return globalThis.process?.getBuiltinModule?.(name);
  } catch {
    return undefined;
  }
}
