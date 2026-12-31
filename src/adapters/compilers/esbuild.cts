// Resolve the pinned binary and the matching protocol together, including
// in isolated pnpm installations. No native executable is shipped to Workers.
export = require('esbuild-wasm/lib/browser.js');
