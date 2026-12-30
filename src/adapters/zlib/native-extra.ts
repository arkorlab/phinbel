import native from 'node:zlib';

import { crc32c as castagnoli } from './checksums.js';
import * as portable from './zip.js';

// Keep the native functions, class identities and private implementation
// details. Only bridge the exports missing from workerd's node:zlib.
const host = native as typeof native & Partial<typeof portable> & { crc32c?: typeof castagnoli };
export const crc32c = host.crc32c ?? castagnoli;
export const ZipEntry = host.ZipEntry ?? portable.ZipEntry;
export const ZipBuffer = host.ZipBuffer ?? portable.ZipBuffer;
export const ZipFile = host.ZipFile ?? portable.ZipFile;
export const createZipArchive = host.createZipArchive ?? portable.createZipArchive;
export const createZipArchiveSync = host.createZipArchiveSync ?? portable.createZipArchiveSync;
export const zipFiles = host.zipFiles ?? portable.zipFiles;
export const getMaxZipContentSize = host.getMaxZipContentSize ?? portable.getMaxZipContentSize;
export const setMaxZipContentSize = host.setMaxZipContentSize ?? portable.setMaxZipContentSize;

/* @__NO_SIDE_EFFECTS__ */
function extend() {
  if (host.crc32c && Object.keys(portable).every((key) => key in native)) return native;
  const api = Object.create(
    Object.getPrototypeOf(native),
    Object.getOwnPropertyDescriptors(native),
  );
  for (const [key, value] of Object.entries({ ...portable, crc32c })) {
    if (!(key in api)) api[key] = value;
  }
  return api;
}
export default /* @__PURE__ */ extend();
