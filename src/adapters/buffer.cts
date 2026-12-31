import shim = require('./buffer-shim.cjs');

// The npm alias keeps the shim local to adapters. It must not intercept
// a bare "buffer" import from the app or change the Worker's globals.
const Bytes = globalThis.Buffer ?? shim.Buffer;

export = Bytes;
