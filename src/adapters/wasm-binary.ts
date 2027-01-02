// Keep bytes passed through fs.readFile() compatible with APIs that
// traditionally compile their input. Do not use a module if the caller
// supplied different bytes, even for another build of the same package.
const assets = new Map<string, WebAssembly.Module>();

export function assetURL(path: string, base: string, module: WebAssembly.Module) {
  const url = new URL(path.replace(/\?phinbel-url$/, ''), base);
  assets.set(url.href, module);
  return url;
}

export function compiled(input: unknown) {
  if (input instanceof WebAssembly.Module) return input;
  if (!assets.size) return;
  const bytes =
    input instanceof ArrayBuffer
      ? new Uint8Array(input)
      : ArrayBuffer.isView(input)
        ? new Uint8Array(input.buffer, input.byteOffset, input.byteLength)
        : undefined;
  if (!bytes) return;
  const fs = globalThis.process?.getBuiltinModule?.('node:fs');
  if (!fs) return;
  for (const [url, module] of assets) {
    if (
      fs.statSync(new URL(url)).size === bytes.length &&
      fs.readFileSync(new URL(url)).equals(bytes)
    )
      return module;
  }
}
