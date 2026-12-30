export function invalid(message: string) {
  return Object.assign(new TypeError(message), { code: 'ERR_INVALID_ARG_TYPE' });
}

export function range(name: string, value: number, min: number, max: number) {
  if (typeof value !== 'number') throw invalid(name + ' must be a number');
  if (!Number.isInteger(value) || value < min || value > max) {
    throw Object.assign(new RangeError(name + ' is out of range'), { code: 'ERR_OUT_OF_RANGE' });
  }
  return value;
}
