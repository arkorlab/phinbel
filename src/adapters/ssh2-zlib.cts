import pako = require('pako');

// ssh2 calls Node's private binding directly for synchronous packet I/O.
// workerd has public zlib streams but its handles have no init/writeSync.
// Adapt just that binding, preserving ssh2's output limits and packet framing.
class ZlibHandle {
  private readonly stream = new pako.ZStream();
  private readonly deflate: boolean;
  private remaining!: Uint32Array;
  onerror!: (message: string, errno: number, code: string) => void;

  constructor(mode: number) {
    this.deflate = mode === 1; // zlib.constants.DEFLATE
  }

  init(
    bits: number,
    level: number,
    memory: number,
    strategy: pako.Z_Strategy,
    remaining: Uint32Array,
  ) {
    this.remaining = remaining;
    const status = this.deflate
      ? pako.zlibDeflateInit2(this.stream, level, 8, bits, memory, strategy)
      : pako.zlibInflateInit2(this.stream, bits);
    if (status !== pako.Z_OK) throw new Error('Unable to initialize SSH compression');
  }

  writeSync(
    flush: pako.Z_FlushMode,
    input: Uint8Array,
    offset: number,
    length: number,
    output: Uint8Array<ArrayBuffer>,
    outOffset: number,
    capacity: number,
  ) {
    const s = this.stream;
    s.input = input;
    s.next_in = offset;
    s.avail_in = length;
    s.output = output;
    s.next_out = outOffset;
    s.avail_out = capacity;
    const status = this.deflate ? pako.zlibDeflate(s, flush) : pako.zlibInflate(s, flush);
    this.remaining[0] = s.avail_out;
    this.remaining[1] = s.avail_in;
    // A full chunk can require another call with no input and no more output.
    if (status !== pako.Z_OK && status !== pako.Z_BUF_ERROR && status !== pako.Z_STREAM_END) {
      this.onerror(
        s.msg || 'Invalid SSH compression data',
        status,
        status === pako.Z_DATA_ERROR ? 'Z_DATA_ERROR' : 'Z_STREAM_ERROR',
      );
    }
  }

  close() {
    if (this.deflate) pako.zlibDeflateEnd(this.stream);
    else pako.zlibInflateEnd(this.stream);
  }
}

export = ZlibHandle;
