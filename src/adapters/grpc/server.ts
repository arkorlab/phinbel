import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { Duplex } from 'node:stream';

import {
  changed,
  contentType,
  custom,
  frame,
  localPort,
  ports,
  unsupported,
  type Fields,
} from './wire.js';

type Done = (err?: Error | null) => void;

// Feed the package's original method lookup, interceptors, serializers and
// flow control. gRPC-Web carries trailing HTTP/2 headers in a final frame.
class ServerStream extends Duplex {
  readonly session;
  readonly rstCode = 0;
  constructor(
    private input: IncomingMessage,
    private output: ServerResponse,
  ) {
    super({ autoDestroy: false });
    this.session = { socket: input.socket };
    input.on('data', (chunk) => {
      if (!this.push(chunk)) input.pause();
    });
    input.pause();
    input.once('end', () => this.push(null));
    input.once('error', (err) => this.destroy(err));
    output.once('close', () => this.destroy());
    this.once('finish', () => this.emit('wantTrailers'));
  }

  override _read() {
    this.input.resume();
  }
  override _write(data: Buffer, _encoding: BufferEncoding, done: Done) {
    this.output.write(data, done);
  }

  respond(headers: Fields, options: { endStream?: boolean }) {
    this.output.statusCode = Number(headers[':status'] ?? 200);
    this.output.setHeader('content-type', contentType);
    if (options?.endStream) {
      this.sendTrailers(headers);
      return;
    }
    for (const [name, value] of custom(headers))
      if (value !== undefined) this.output.setHeader(name, value);
  }
  sendTrailers(fields: Fields) {
    const lines = [
      'grpc-status: ' + Number(fields['grpc-status'] ?? 2),
      'grpc-message: ' +
        String(fields['grpc-message'] ?? '')
          .replaceAll('\r', '%0D')
          .replaceAll('\n', '%0A'),
    ];
    for (const [key, value] of custom(fields)) {
      for (const item of Array.isArray(value) ? value : [value])
        if (item !== undefined) lines.push(key + ': ' + item);
    }
    this.output.end(frame(Buffer.from(lines.join('\r\n') + '\r\n'), 0x80));
    this.destroy();
  }
}

interface Service {
  _streamHandler(extra: unknown[], stream: ServerStream, headers: Fields): void;
}
interface Credentials {
  _isSecure(): boolean;
  _getInterceptors(): unknown[];
}

export function address(target: string) {
  const port = localPort(target);
  if (port === undefined)
    throw unsupported('Worker gRPC servers require a loopback address and port');
  return [{ host: '127.0.0.1', port }];
}

export function listen(service: Service, credentials: Credentials) {
  if (credentials._isSecure()) throw unsupported('Worker gRPC listeners do not implement TLS');
  const local = ports();
  const server = createServer((request, response) => {
    if (ports() !== local) {
      response.writeHead(404).end();
      return;
    }
    if (request.method !== 'POST') {
      response.writeHead(405, { allow: 'POST' }).end();
      return;
    }
    const type = request.headers['content-type']?.split(';', 1)[0].trim().toLowerCase();
    if (type !== contentType && type !== 'application/grpc-web') {
      response.writeHead(415).end();
      return;
    }
    const stream = new ServerStream(request, response);
    service._streamHandler(credentials._getInterceptors(), stream, {
      ...request.headers,
      ':authority': request.headers.host,
      ':path': request.url?.split('?', 1)[0],
      ':method': 'POST',
      'content-type': 'application/grpc+proto',
    });
  });
  server.once('listening', () => {
    const addr = server.address();
    if (!addr || typeof addr === 'string') return;
    const port = addr.port;
    local.listeners.add(port);
    changed(local);
    server.once('close', () => {
      local.listeners.delete(port);
      changed(local);
    });
  });
  return server;
}
