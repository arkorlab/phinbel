import Events from 'node:events';

import { cursorTo, moveCursor, clearLine, clearScreenDown, Readline } from './readline/cursor.js';
import { interfaces, type Interfaces } from './readline/interface.js';
import { emitKeypressEvents } from './readline/keys.js';

function member<K extends keyof Interfaces>(key: K) {
  return interfaces(Events)[key];
}
const Interface = /* @__PURE__ */ member('Interface');
const createInterface = /* @__PURE__ */ member('createInterface');
const PromiseInterface = /* @__PURE__ */ member('PromiseInterface');
const createPromiseInterface = /* @__PURE__ */ member('createPromiseInterface');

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
