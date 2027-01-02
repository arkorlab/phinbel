import { readFile, unlink, writeFile } from 'node:fs/promises';
import { gunzipSync } from 'node:zlib';

type Packet = { action: string; status?: string; data?: unknown };
type Handler = (packet: Packet) => void;
interface Engine {
  setAdapter(adapter: Record<string, unknown>): void;
  dispatchHandlers(packet: Packet, reply: Handler): void;
}

function local(path: string) {
  if (/^[\w+.-]+:/.test(path)) throw new Error('OCR requires a local Worker file or image bytes');
  return path;
}

async function loadImage(input: unknown): Promise<Uint8Array> {
  if (input instanceof Uint8Array) return input;
  if (input instanceof Blob) return new Uint8Array(await input.arrayBuffer());
  if (input instanceof ArrayBuffer) return new Uint8Array(input);
  if (typeof input === 'string') {
    const match = /^data:image\/[\w+.-]+;base64,/i.exec(input);
    if (match) return Buffer.from(input.slice(match[0].length), 'base64');
    return readFile(local(input));
  }
  throw new TypeError('Expected a local image path, Uint8Array, ArrayBuffer or Blob');
}

// Each createWorker() gets a private instance of the original engine, FS,
// and language state. Serialize its messages just as a dedicated worker does.
class LocalOCR {
  private queue = Promise.resolve();
  private closing = false;
  onerror?: (e: Error) => void;
  onmessage?: Handler;
  constructor(private engine?: Engine) {}
  send(packet: Packet) {
    if (this.closing) throw new Error('OCR worker terminated');
    const closing = packet.action === 'terminate';
    if (closing) this.closing = true;
    const run = () =>
      new Promise<void>((resolve, reject) => {
        this.engine!.dispatchHandlers(packet, (result) => {
          try {
            if (!closing) this.onmessage?.(result);
            if (result.status === 'progress') return;
            if (closing && result.status === 'reject') reject(new Error(String(result.data)));
            else resolve();
          } catch (error) {
            reject(error);
          }
        });
      });
    this.queue = this.queue.then(run);
    return this.queue;
  }
  async terminate() {
    try {
      await this.send({ action: 'terminate' });
    } finally {
      this.engine = undefined;
      this.onmessage = undefined;
      this.onerror = undefined;
    }
  }
}

export function workers(factory: () => Engine, core: unknown, english: () => Uint8Array) {
  return {
    defaultOptions: { logger: () => {}, cacheMethod: 'none' },
    loadImage,
    spawnWorker(options: Record<string, unknown>) {
      if (options.workerPath || options.corePath)
        throw new Error('External OCR scripts are unavailable');
      const engine = factory();
      engine.setAdapter({
        getCore: async () => core,
        readCache: readFile,
        writeCache: writeFile,
        deleteCache: unlink,
        gunzip: gunzipSync,
        language: (lang: string, path?: string, gzip = true) => {
          if (!/^[\w.-]+$/.test(lang) || lang === '.' || lang === '..')
            throw new Error('Invalid OCR language');
          if (
            lang === 'eng' &&
            (!path || /(?:^|\/)@tesseract\.js-data\/eng\/4\.0\.0\/?$/.test(path))
          )
            return english();
          if (!path) throw new Error('Provide local traineddata for OCR language ' + lang);
          return readFile(local(path) + '/' + lang + '.traineddata' + (gzip ? '.gz' : ''));
        },
      });
      return new LocalOCR(engine);
    },
    send(worker: LocalOCR, packet: Packet) {
      worker.send(packet).catch((error) => worker.onerror?.(error));
    },
    onMessage(worker: LocalOCR, callback: Handler) {
      worker.onmessage = callback;
    },
    terminateWorker(worker: LocalOCR) {
      return worker.terminate();
    },
  };
}
