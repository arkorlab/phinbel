import { invalid } from '../validation.js';

export function abortError(cause?: unknown, message = 'The operation was aborted') {
  return Object.assign(new Error(message, { cause }), { name: 'AbortError', code: 'ABORT_ERR' });
}

export function checkSignal(signal?: AbortSignal) {
  if (signal !== undefined && !(signal instanceof AbortSignal))
    throw invalid('signal must be an AbortSignal');
}

export function invalidValue(name: string) {
  return Object.assign(new TypeError('Invalid value for ' + name), {
    code: 'ERR_INVALID_ARG_VALUE',
  });
}

export function unimplemented(error: unknown) {
  return (error as NodeJS.ErrnoException)?.code === 'ERR_METHOD_NOT_IMPLEMENTED';
}
