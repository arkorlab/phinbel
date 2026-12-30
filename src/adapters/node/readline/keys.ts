export interface Key {
  sequence?: string;
  name?: string;
  ctrl?: boolean;
  meta?: boolean;
  shift?: boolean;
  code?: string;
}

const names: Record<string, string> = {
  '\r': 'return',
  '\n': 'enter',
  '\t': 'tab',
  '\x7f': 'backspace',
  '\b': 'backspace',
  '\x1b': 'escape',
  ' ': 'space',
};
const codes: Record<string, string> = {
  A: 'up',
  B: 'down',
  C: 'right',
  D: 'left',
  H: 'home',
  F: 'end',
  Z: 'tab',
  '1~': 'home',
  '2~': 'insert',
  '3~': 'delete',
  '4~': 'end',
  '5~': 'pageup',
  '6~': 'pagedown',
  P: 'f1',
  Q: 'f2',
  R: 'f3',
  S: 'f4',
};
type Press = (character: string | undefined, key: Key) => void;

// Escape sequences and multi-byte UTF-8 characters can span data events.
export function keyDecoder(press: Press, escapeCodeTimeout = 500) {
  let pending = '';
  let timer: ReturnType<typeof setTimeout> | undefined;
  function clear() {
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
    pending = '';
  }
  function character(sequence: string) {
    const meta = sequence.length > 1 && sequence.startsWith('\x1b');
    const value = meta ? sequence.slice(1) : sequence;
    const ctrl = !names[value] && value.charCodeAt(0) <= 26;
    const name =
      names[value] ??
      (ctrl
        ? String.fromCharCode(96 + value.charCodeAt(0))
        : /^[a-z0-9]$/i.test(value)
          ? value.toLowerCase()
          : undefined);
    press(meta ? undefined : value, { sequence, name, ctrl, meta, shift: /^[A-Z]$/.test(value) });
  }
  function push(text: string) {
    for (const char of text) {
      if (!pending && char !== '\x1b') {
        character(char);
        continue;
      }
      pending += char;
      if (pending === '\x1b' || (/^\x1b(?:\[|O)[0-9;]*$/.test(pending) && pending.length < 32))
        continue;
      const sequence = pending;
      clear();
      const match = /^\x1b([O[])(\d*)(?:;(\d+))?([A-Za-z~])$/.exec(sequence);
      if (!match) {
        character(sequence);
        continue;
      }
      const [, prefix, digits, modifier, last] = match;
      const key = last === '~' ? digits + last : last;
      const mask = Number(modifier ?? 1) - 1;
      press(undefined, {
        sequence,
        code: prefix + key,
        name: codes[key],
        ctrl: !!(mask & 4),
        meta: !!(mask & 10),
        shift: !!(mask & 1) || last === 'Z',
      });
    }
    if (pending && timer === undefined) timer = setTimeout(flush, escapeCodeTimeout);
  }
  function flush() {
    const rest = pending;
    clear();
    if (rest) character(rest);
  }
  return { push, clear, flush };
}

const enabled = new WeakSet<NodeJS.ReadableStream>();

export function emitKeypressEvents(
  stream: NodeJS.ReadableStream,
  options?: { escapeCodeTimeout?: number },
) {
  if (enabled.has(stream)) return;
  enabled.add(stream);
  const decoder = new TextDecoder('utf-8', { ignoreBOM: true });
  const keys = keyDecoder(
    (ch, key) => stream.emit('keypress', ch, key),
    options?.escapeCodeTimeout,
  );
  const data = (chunk: Uint8Array | string) =>
    keys.push(typeof chunk === 'string' ? chunk : decoder.decode(chunk, { stream: true }));
  function listen(event: string | symbol) {
    if (event !== 'keypress') return;
    stream.removeListener('newListener', listen);
    stream.on('data', data);
  }
  function remove(event: string | symbol) {
    if (event !== 'keypress' || stream.listenerCount('keypress') !== 0) return;
    stream.removeListener('data', data);
    keys.clear();
    stream.on('newListener', listen);
  }
  if (stream.listenerCount('keypress')) listen('keypress');
  else stream.on('newListener', listen);
  stream.on('removeListener', remove);
  stream.once('end', () => {
    keys.push(decoder.decode());
    keys.flush();
    stream.removeListener('data', data);
    stream.removeListener('newListener', listen);
    stream.removeListener('removeListener', remove);
    enabled.delete(stream);
  });
}
