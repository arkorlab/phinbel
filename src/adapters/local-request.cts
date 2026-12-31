import type { RequestOptions } from 'node:http';
const { STATUS_CODES, validateHeaderName, validateHeaderValue } =
  require('node:http') as typeof import('node:http');
const { Readable, Writable } = require('node:stream') as typeof import('node:stream');

// SuperTest starts a Node HTTP server for an in-process test. Its port
// identifies a handler in workerd, not a loopback TCP socket. Dispatch via
// the runtime's HTTP bridge and leave SuperAgent's normal response handling
// (parsers, redirects, timeouts, assertions) in place.
const { handleAsNodeRequest } = require('cloudflare:node') as {
  handleAsNodeRequest: (port: number, request: Request) => Promise<Response>;
};
type Value = string | number | readonly string[];
type Done = (error?: Error | null) => void;

class LocalRequest extends Writable {
  #headers: Record<string, Value> = Object.create(null);
  #controller = new AbortController();
  #body: Buffer[] = [];
  readonly method: string;
  readonly path: string;
  constructor(
    private port: number,
    options: RequestOptions,
  ) {
    super({ autoDestroy: false });
    this.method = options.method ?? 'GET';
    this.path = options.path ?? '/';
    for (const [key, value] of Object.entries(options.headers ?? {}))
      if (value !== undefined) this.setHeader(key, value);
  }
  getHeaders() {
    return { ...this.#headers };
  }
  getHeader(name: string) {
    return this.#headers[name.toLowerCase()];
  }
  setHeader(name: string, value: Value) {
    validateHeaderName(name);
    for (const item of Array.isArray(value) ? value : [value])
      validateHeaderValue(name, String(item));
    this.#headers[name.toLowerCase()] = value;
    return this;
  }
  removeHeader(name: string) {
    delete this.#headers[name.toLowerCase()];
  }
  // All writes go directly into a single request body. There is no TCP delay.
  setNoDelay() {
    return this;
  }
  abort() {
    this.destroy();
  }
  override _destroy(error: Error | null, done: Done) {
    this.#controller.abort();
    this.#body.length = 0;
    done(error);
  }
  override _write(chunk: Buffer, _encoding: BufferEncoding, done: Done) {
    this.#body.push(Buffer.from(chunk));
    done();
  }
  override _final(done: Done) {
    this.#dispatch().then(
      () => done(),
      (error) => done(error),
    );
  }
  async #dispatch() {
    const headers = new Headers();
    for (const [name, value] of Object.entries(this.#headers))
      for (const part of Array.isArray(value) ? value : [value]) headers.append(name, String(part));
    if (!headers.has('host')) headers.set('host', '127.0.0.1:' + this.port);
    const request = new Request('http://127.0.0.1:' + this.port + this.path, {
      method: this.method,
      headers,
      signal: this.#controller.signal,
      body: this.#body.length ? new Uint8Array(Buffer.concat(this.#body)) : undefined,
    });
    this.#body.length = 0;
    const response = await handleAsNodeRequest(this.port, request);
    if (this.destroyed) {
      await response.body?.cancel();
      return;
    }
    const stream = response.body
      ? Readable.fromWeb(response.body as unknown as Parameters<typeof Readable.fromWeb>[0])
      : Readable.from([]);
    const fields: Record<string, string | string[]> = Object.fromEntries(response.headers);
    const cookies = response.headers.getSetCookie();
    if (cookies.length) fields['set-cookie'] = cookies;
    Object.assign(stream, {
      headers: fields,
      statusCode: response.status,
      statusMessage: response.statusText || STATUS_CODES[response.status],
      req: this,
    });
    stream.once('close', () => this.destroy());
    this.emit('response', stream);
  }
}
export = LocalRequest;
