// getRandomValues limits individual views to 65,536 bytes.
function fill(bytes: Uint8Array) {
  for (let offset = 0; offset < bytes.length; offset += 65536) {
    crypto.getRandomValues(bytes.subarray(offset, offset + 65536));
  }
}

export = fill;
