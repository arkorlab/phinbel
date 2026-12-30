import { basename, dirname, join, normalize } from 'node:path';

// Restrict native imports to the generated facades. Otherwise the zlib rule
// redirects its own imports recursively and bundles host stubs.
const nativeDir = join(import.meta.dirname, 'adapters/zlib');
export function nativeBinding(source: string, importer: string) {
  return (
    source.startsWith('node:') &&
    /^native(?:-[\w-]+)?\.js$/.test(basename(importer)) &&
    normalize(dirname(importer)) === nativeDir
  );
}

// Webpack-family Worker targets cannot read node: URLs and can emit a
// classic script. Use the compatibility runtime's synchronous module lookup
// for these internal dependencies only, after project externals.
export function workerExternal(request?: string, issuer?: string) {
  if (request && issuer && nativeBinding(request, issuer))
    return 'var globalThis.process.getBuiltinModule(' + JSON.stringify(request) + ')';
}
