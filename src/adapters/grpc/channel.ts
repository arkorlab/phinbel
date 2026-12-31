import dispatch from './bridge.cjs';
import {
  changed,
  contentType,
  custom,
  frame,
  localPort,
  ports,
  unsupported,
  type Fields,
  type Ports,
} from './wire.js';

// Use the caller's exact grpc-js metadata and stream decoder classes.
interface Metadata {
  toHttp2Headers(): Fields;
}
interface MetadataClass {
  new (): Metadata;
  fromHttp2Headers(fields: Fields): Metadata;
}
interface Decoder {
  new (limit: number): { write(chunk: Buffer): Buffer[] };
}
interface Listener {
  onReceiveMessage(value: Buffer): void;
  onReceiveMetadata(value: Metadata): void;
  onReceiveStatus(value: { code: number; details: string; metadata: Metadata }): void;
}
interface Options {
  'grpc.max_send_message_length'?: number;
  'grpc.max_receive_message_length'?: number;
}
type Deadline = number | Date;

function trailers(block: Buffer) {
  const fields: Fields = Object.create(null);
  for (const line of block.toString().split('\r\n')) {
    const i = line.indexOf(':');
    if (i < 1) continue;
    const key = line.slice(0, i).toLowerCase();
    const value = line.slice(i + 1).trim();
    const last = fields[key];
    if (last === undefined) fields[key] = value;
    else if (Array.isArray(last)) last.push(value);
    else fields[key] = [String(last), value];
  }
  return fields;
}

class Call {
  private readonly abort = new AbortController();
  private readonly messages: Buffer[] = [];
  private metadata?: Metadata;
  private listener?: Listener;
  private timer?: ReturnType<typeof setTimeout>;
  private reading = false;
  private resume?: () => void;
  private done = false;

  constructor(
    private channel: Channel,
    private path: string,
    private deadline: number,
    private id: number,
  ) {}

  getPeer() {
    return '127.0.0.1:' + this.channel.port;
  }
  getCallNumber() {
    return this.id;
  }
  getAuthContext() {
    return null;
  }
  setCredentials() {
    throw unsupported('Per-call credentials require a secure gRPC channel');
  }

  start(metadata: Metadata, listener: Listener) {
    this.listener = listener;
    this.metadata = metadata;
    this.channel.active.add(this);
    const time = this.deadline - Date.now();
    if (time <= 0) this.cancelWithStatus(4, 'Deadline exceeded');
    else if (time <= 2147483647)
      this.timer = setTimeout(() => this.cancelWithStatus(4, 'Deadline exceeded'), time);
  }
  startRead() {
    this.reading = true;
    this.resume?.();
    this.resume = undefined;
  }
  private finish(code: number, details: string, fields: Fields = {}) {
    if (this.done) return;
    this.done = true;
    this.channel.active.delete(this);
    clearTimeout(this.timer);
    this.resume?.();
    this.messages.length = 0;
    const metadata = this.channel.Metadata.fromHttp2Headers(Object.fromEntries(custom(fields)));
    queueMicrotask(() => this.listener?.onReceiveStatus({ code, details, metadata }));
  }
  cancelWithStatus(code: number, details: string) {
    if (this.done) return;
    this.finish(code, details);
    this.abort.abort();
  }
  sendMessageWithContext(context: { callback?: (e?: Error | null) => void }, message: Buffer) {
    const limit = this.channel.options['grpc.max_send_message_length'] ?? -1;
    if (limit >= 0 && message.length > limit)
      this.cancelWithStatus(8, 'Sent message larger than max');
    if (!this.done) this.messages.push(frame(message));
    if (context.callback) queueMicrotask(() => context.callback?.());
  }
  halfClose() {
    if (!this.done) this.send().catch((error) => this.cancelWithStatus(13, String(error)));
  }

  // The binary gRPC-Web request is buffered until the client half-closes.
  // Responses are decoded incrementally, respecting the client's read demand.
  private async send() {
    const channel = this.channel;
    if (channel.getConnectivityState() !== 2) {
      this.finish(14, 'No live Worker gRPC listener at ' + this.getPeer());
      return;
    }
    const headers = new Headers();
    for (const [name, values] of custom(this.metadata!.toHttp2Headers())) {
      for (const value of Array.isArray(values) ? values : [values]) {
        if (value !== undefined) headers.append(name, String(value));
      }
    }
    headers.set('content-type', contentType);
    headers.set('x-grpc-web', '1');
    const time = Math.ceil(this.deadline - Date.now());
    if (time <= 0) return this.cancelWithStatus(4, 'Deadline exceeded');
    if (time < 1e8) headers.set('grpc-timeout', time + 'm');
    const url = new URL('http://' + this.getPeer());
    url.pathname = this.path;
    const request = new Request(url, {
      method: 'POST',
      headers,
      body: new Uint8Array(Buffer.concat(this.messages)),
      signal: this.abort.signal,
    });
    this.messages.length = 0;
    const response = await dispatch(channel.port, request);
    if (this.done) {
      await response.body?.cancel();
      return;
    }
    if (!response.ok || !response.body) {
      this.finish(14, 'Worker gRPC bridge returned HTTP ' + response.status);
      return;
    }
    const fields = Object.fromEntries(custom(Object.fromEntries(response.headers)));
    this.listener!.onReceiveMetadata(channel.Metadata.fromHttp2Headers(fields));
    const limit = channel.options['grpc.max_receive_message_length'] ?? 4 * 1024 ** 2;
    const decoder = new channel.Decoder(-1);
    const reader = response.body.getReader();
    try {
      while (!this.done) {
        const next = await reader.read();
        if (next.done) break;
        for (const packet of decoder.write(Buffer.from(next.value))) {
          if (this.done) return;
          const body = packet.subarray(5);
          if (packet[0] === 0x80) {
            const status = trailers(body);
            const code = Number(status['grpc-status']);
            this.finish(
              Number.isInteger(code) ? code : 2,
              decodeURI(String(status['grpc-message'] ?? '')),
              status,
            );
            return;
          }
          if (packet[0] !== 0) return this.cancelWithStatus(12, 'Unsupported gRPC-Web encoding');
          if (limit >= 0 && body.length > limit)
            return this.cancelWithStatus(8, 'Received message larger than max');
          if (!this.reading)
            await new Promise<void>((resolve) => {
              this.resume = resolve;
            });
          if (this.done) return;
          this.reading = false;
          this.listener!.onReceiveMessage(body);
        }
      }
      if (!this.done) this.finish(2, 'Missing gRPC-Web trailers');
    } finally {
      await reader.cancel();
    }
  }
}

class Channel {
  readonly active = new Set<Call>();
  private closed = false;
  private next = 1;
  private local: Ports = ports();
  constructor(
    private target: string,
    readonly port: number,
    readonly options: Options,
    readonly Metadata: MetadataClass,
    readonly Decoder: Decoder,
  ) {}
  getTarget() {
    return this.target;
  }
  getChannelzRef() {
    throw unsupported('Local Worker channels do not support channelz');
  }
  getConnectivityState() {
    if (this.closed) return 4;
    return ports() === this.local && this.local.listeners.has(this.port) ? 2 : 3;
  }
  watchConnectivityState(state: number, deadline: Deadline, callback: (e?: Error) => void) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (err?: Error) => {
      if (!this.local.watchers.delete(watch)) return;
      clearTimeout(timer);
      queueMicrotask(() => callback(err));
    };
    const watch = () => {
      if (this.getConnectivityState() !== state) finish();
    };
    this.local.watchers.add(watch);
    const time = Number(deadline) - Date.now();
    if (time <= 2147483647)
      timer = setTimeout(() => finish(new Error('Deadline exceeded')), Math.max(0, time));
    watch();
  }
  createCall(method: string, deadline: Deadline) {
    if (this.closed) throw new Error('Channel closed');
    return new Call(this, method, Number(deadline), this.next++);
  }
  close() {
    this.closed = true;
    for (const call of this.active) call.cancelWithStatus(1, 'Channel closed');
    changed(this.local);
  }
}
export function connect(
  target: string,
  credentials: { _isSecure(): boolean },
  options: Options | undefined,
  Metadata: MetadataClass,
  Decoder: Decoder,
) {
  const port = localPort(target);
  if (port === undefined) return;
  if (credentials._isSecure()) throw unsupported('Local Worker gRPC does not implement TLS');
  return new Channel(target, port, options ?? {}, Metadata, Decoder);
}
