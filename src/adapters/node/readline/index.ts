import { cursorTo, moveCursor, clearLine, clearScreenDown, Readline } from './cursor.js';
import {
  CallbackInterface as Interface,
  PromiseInterface,
  createInterface,
  createPromiseInterface,
} from './interface.js';
import { emitKeypressEvents } from './keys.js';

export {
  Interface,
  createInterface,
  emitKeypressEvents,
  cursorTo,
  moveCursor,
  clearLine,
  clearScreenDown,
};
export const promises = {
  Interface: PromiseInterface,
  createInterface: createPromiseInterface,
  Readline,
};

export default {
  Interface,
  createInterface,
  emitKeypressEvents,
  cursorTo,
  moveCursor,
  clearLine,
  clearScreenDown,
  promises,
};
