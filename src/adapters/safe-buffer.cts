import shim = require('./buffer-shim.cjs');

import Bytes = require('./buffer.cjs');

// safe-buffer 5 forwards the buffer module on modern runtimes. Keep
// SlowBuffer allocations compatible with the runtime's Buffer as well.
function SlowBuffer(size: number) {
  return Bytes.alloc(Number(size) || 0);
}

export = { ...shim, Buffer: Bytes, SlowBuffer };
