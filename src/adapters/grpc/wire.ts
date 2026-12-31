import hooks from '../modules/hooks.cjs';

// workerd's node:http listeners are handler registrations, not OS sockets.
// Calls are deliberately confined to bindings opened in the current operation.
export interface Ports {
  listeners: Set<number>;
  watchers: Set<() => void>;
}
const registry = new WeakMap<object, Ports>();
export function ports() {
  const key = hooks.scope();
  let current = registry.get(key);
  if (!current) {
    current = { listeners: new Set(), watchers: new Set() };
    registry.set(key, current);
  }
  return current;
}
export function changed(local: Ports) {
  for (const notify of [...local.watchers]) notify();
}
export function unsupported(message: string) {
  return Object.assign(new Error(message), { code: 'ENOTSUP' });
}
export function localPort(target: string) {
  const match = /^(?:dns:\/{1,3})?(?:127\.0\.0\.1|localhost|\[::1\]):(\d{1,5})$/i.exec(target);
  if (match && Number(match[1]) <= 65535) return Number(match[1]);
}

export const contentType = 'application/grpc-web+proto';
export function frame(data: Buffer, flag = 0) {
  const packet = Buffer.allocUnsafe(data.length + 5);
  packet[0] = flag;
  packet.writeUInt32BE(data.length, 1);
  data.copy(packet, 5);
  return packet;
}
export type Fields = Record<string, string | string[] | number | undefined>;
export function custom(fields: Fields) {
  return Object.entries(fields).filter(
    ([key]) =>
      !key.startsWith(':') &&
      ![
        'content-type',
        'content-length',
        'connection',
        'transfer-encoding',
        'trailer',
        'te',
        'grpc-status',
        'grpc-message',
        'grpc-encoding',
        'grpc-accept-encoding',
      ].includes(key),
  );
}
