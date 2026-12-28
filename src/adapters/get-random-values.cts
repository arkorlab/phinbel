function getRandomValues<T extends ArrayBufferView<ArrayBuffer>>(bytes: T) {
  return crypto.getRandomValues(bytes);
}

export = getRandomValues;
