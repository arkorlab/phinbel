// Legacy SDK packages redirect only this ESM helper through a browser
// mapping. Their CommonJS builds inline the Node decoder.
export { toUtf8 } from './utf8.js';
