// Before 1.2 this API only filled the caller's view, returning undefined.
function getRandomValues(bytes: ArrayBufferView<ArrayBuffer>) {
  crypto.getRandomValues(bytes);
}

export = getRandomValues;
