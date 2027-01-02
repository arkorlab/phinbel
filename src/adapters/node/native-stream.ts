// Keep the CRC adapter's CommonJS API while binding workerd's external
// stream module through a static ESM import, including on v1 Workers.
export { Writable } from 'node:stream';
