import { readFileSync } from 'node:fs';
import { Readable } from 'node:stream';

import type { CanvasKit, EmulatedCanvas2D, Image as SkImage, PathBuilder } from 'canvaskit-wasm';
import { encode as jpeg } from 'jpeg-js';

import wasmModule from '../portable/canvas.wasm';

type Matrix = new (init?: number[]) => DOMMatrix;
type Geometry = { DOMMatrix: Matrix };
type Backend = 'canvas' | '@napi-rs/canvas' | 'skia-canvas';
type Kit = CanvasKit & {
  WorkerPath: new (input?: unknown) => { getBuilder(): PathBuilder; dispose(): void };
  WorkerContext: typeof CanvasRenderingContext2D;
  WorkerImageData: typeof ImageData;
};

const kit: Kit = require('../portable/canvas.cjs')({ wasmModule });
const release = new FinalizationRegistry<{ dispose(): void }>((value) => value.dispose());
const drop = new FinalizationRegistry<{ delete(): void }>((value) => value.delete());
const fonts = new Map<string, Uint8Array>();
// Each package exposes its own constructor. Instances still share the
// same raster engine and must be usable as drawImage inputs across packages.
interface Raster {
  toBufferSync(): Buffer;
}
const canvases = new WeakSet<Raster>();
function isRaster(value: unknown): value is Raster {
  return typeof value === 'object' && value !== null && canvases.has(value as Raster);
}
const maxPixels = 8 * 1024 * 1024;

function dimension(n: number) {
  if (!Number.isFinite(n) || n < 0 || n > 32768) throw new RangeError('Invalid canvas dimension');
  return Math.floor(n);
}
function limit(w: number, h: number) {
  if (w * h > maxPixels) throw new RangeError('Canvas exceeds the Worker pixel limit');
}
function format(input: string) {
  const name = input.toLowerCase().replace(/^image\//, '');
  if (name === 'jpg' || name === 'jpeg') return 'image/jpeg';
  if (name === 'png') return 'image/png';
  throw new TypeError('Expected PNG or JPEG output');
}
function quality(value?: number | { quality?: number }) {
  const q = typeof value === 'number' ? value : value?.quality;
  if (q == null) return 92;
  if (!Number.isFinite(q) || q < 0 || q > 100) throw new RangeError('Invalid JPEG quality');
  return Math.max(1, Math.round(q <= 1 ? q * 100 : q));
}

class Path2D extends kit.WorkerPath {
  constructor(input?: string | Path2D) {
    super(input);
    drop.register(this, this.getBuilder(), this);
    const dispose = this.dispose.bind(this);
    this.dispose = () => {
      if (drop.unregister(this)) dispose();
    };
  }
}

function bytes(src: string | Uint8Array | ArrayBuffer) {
  if (typeof src !== 'string') return src instanceof ArrayBuffer ? new Uint8Array(src) : src;
  if (src.startsWith('data:')) {
    const comma = src.indexOf(',');
    if (comma < 0) throw new TypeError('Malformed data URL');
    return src.slice(0, comma).endsWith(';base64')
      ? Buffer.from(src.slice(comma + 1), 'base64')
      : Buffer.from(decodeURIComponent(src.slice(comma + 1)));
  }
  return readFileSync(src);
}

class Image {
  #image?: SkImage;
  #source?: string | Uint8Array | ArrayBuffer;
  onload?: () => void;
  onerror?: (err: Error) => void;
  width = 0;
  height = 0;
  get naturalWidth() {
    return this.#image?.width() ?? 0;
  }
  get naturalHeight() {
    return this.#image?.height() ?? 0;
  }
  get complete() {
    return !!this.#image;
  }
  get src() {
    return this.#source ?? '';
  }
  set src(input: string | ArrayBuffer | Uint8Array) {
    this.#source = input;
    this.dispose();
    try {
      const encoded = bytes(input);
      if (encoded.length > 32 * 1024 * 1024)
        throw new RangeError('Image input exceeds the Worker limit');
      const image = kit.MakeImageFromEncoded(encoded);
      if (!image) throw new TypeError('Unable to decode the image');
      this.#image = image;
      drop.register(this, image, this);
      limit(image.width(), image.height());
      this.width = image.width();
      this.height = image.height();
    } catch (error) {
      this.dispose();
      if (!this.onerror) throw error;
      const fail = this.onerror;
      queueMicrotask(() => fail(error as Error));
      return;
    }
    if (this.onload) queueMicrotask(() => this.onload?.());
  }
  async decode() {
    this.drawable();
  }
  drawable() {
    if (!this.#image) throw new Error('No image has been decoded');
    return this.#image;
  }
  dispose() {
    drop.unregister(this);
    this.#image?.delete();
    this.#image = undefined;
  }
}
async function loadImage(input: string | ArrayBuffer | Uint8Array | URL) {
  let source = input instanceof URL ? input.href : input;
  if (typeof source === 'string' && /^https?:\/\//.test(source)) {
    const result = await fetch(source);
    if (!result.ok) throw new Error('Image request failed (' + result.status + ')');
    source = await result.arrayBuffer();
  }
  const image = new Image();
  image.src = source;
  return image;
}

function register(data: Uint8Array, family: string) {
  if (!family || !(data instanceof Uint8Array))
    throw new TypeError('A font buffer and family are required');
  fonts.set(family, Uint8Array.from(data));
  return true;
}

export function backend(geometry: Geometry, kind: Backend): Record<string, unknown> {
  class Canvas {
    #w: number;
    #h: number;
    #surface?: EmulatedCanvas2D;
    #context?: CanvasRenderingContext2D;
    readonly style = {};
    constructor(w = 300, h = 150, type?: string) {
      canvases.add(this);
      if (type && type !== 'image') throw new TypeError('Only raster canvases are supported');
      this.#w = dimension(w);
      this.#h = dimension(h);
      limit(this.#w, this.#h);
    }
    get width() {
      return this.#w;
    }
    get height() {
      return this.#h;
    }
    set width(value: number) {
      const n = dimension(value);
      limit(n, this.#h);
      this.#w = n;
      this.dispose();
    }
    set height(value: number) {
      const n = dimension(value);
      limit(this.#w, n);
      this.#h = n;
      this.dispose();
    }
    dispose() {
      release.unregister(this);
      this.#surface?.dispose();
      this.#surface = undefined;
    }
    surface() {
      if (!this.#surface) {
        const canvas = kit.MakeCanvas(this.#w || 1, this.#h || 1);
        if (!canvas) throw new Error('Could not allocate the Skia surface');
        this.#surface = canvas;
        release.register(this, canvas, this);
        for (const [family, data] of fonts) canvas.loadFont(data, { family });
      }
      return this.#surface;
    }
    getContext(type: string) {
      if (type !== '2d') return null;
      // Canvas width/height assignments reset drawing state. A previously
      // acquired context must continue targeting the new surface.
      const drawing = () => this.surface().getContext('2d')!;
      const canvas = this;
      this.#context ??= new Proxy(
        Object.create(kit.WorkerContext.prototype) as CanvasRenderingContext2D,
        {
          get(_target, key) {
            if (key === 'canvas') return canvas;
            if (key === 'reset') return () => canvas.dispose();
            const ctx = drawing();
            if (key === 'getTransform')
              return () => {
                const m = (drawing() as unknown as { currentTransform: DOMMatrix })
                  .currentTransform;
                return new geometry.DOMMatrix([m.a, m.b, m.c, m.d, m.e, m.f]);
              };
            if (key === 'setTransform')
              return (...args: number[] | [DOMMatrix]) => {
                if (args.length === 0) return drawing().resetTransform();
                if (args.length === 1 && typeof args[0] === 'object') {
                  const { a = 1, b = 0, c = 0, d = 1, e = 0, f = 0 } = args[0];
                  return drawing().setTransform(a, b, c, d, e, f);
                }
                return Reflect.apply(drawing().setTransform, drawing(), args);
              };
            if (key === 'drawImage' || key === 'createPattern')
              return (source: unknown, ...args: unknown[]) => {
                let image = source;
                if (source instanceof Image) image = source.drawable();
                else if (isRaster(source))
                  image = canvas.surface().decodeImage(source.toBufferSync());
                return Reflect.apply(drawing()[key], drawing(), [image, ...args]);
              };
            const value = Reflect.get(ctx, key);
            if (typeof value !== 'function') return value;
            return (...args: unknown[]) =>
              Reflect.apply(Reflect.get(drawing(), key), drawing(), args);
          },
          set(_target, key, value) {
            return Reflect.set(drawing(), key, value);
          },
          has(_target, key) {
            return key === 'canvas' || key === 'getTransform' || key in drawing();
          },
        },
      );
      return this.#context;
    }
    toDataURL(codec = 'image/png', options?: number | { quality?: number }): string {
      if (!this.#w || !this.#h) return 'data:,';
      const mime = format(codec);
      if (mime === 'image/jpeg')
        return 'data:image/jpeg;base64,' + this.toBufferSync(mime, options).toString('base64');
      const encoded = this.surface().toDataURL(mime);
      if (!encoded) throw new Error('Could not encode the PNG');
      return encoded;
    }
    toBufferSync(codec = 'image/png', options?: number | { quality?: number }): Buffer {
      if (!this.#w || !this.#h) throw new RangeError('Cannot encode an empty canvas');
      // The CPU-only CanvasKit build includes a JPEG decoder but no encoder.
      if (format(codec) === 'image/jpeg') {
        const width = this.#w,
          height = this.#h;
        const { data } = this.getContext('2d')!.getImageData(0, 0, width, height);
        for (let i = 0; i < data.length; i += 4) {
          const alpha = data[i + 3] / 255;
          data[i] *= alpha;
          data[i + 1] *= alpha;
          data[i + 2] *= alpha;
        }
        return Buffer.from(
          jpeg({ width, height, data: new Uint8Array(data.buffer) }, quality(options)).data,
        );
      }
      const data = this.toDataURL(codec, options);
      return Buffer.from(data.slice(data.indexOf(',') + 1), 'base64');
    }
    toBuffer(codec = 'image/png', options?: number | { quality?: number }) {
      return kind === 'skia-canvas'
        ? this.encode(codec, options)
        : this.toBufferSync(codec, options);
    }
    encodeSync(codec: string, options?: number | { quality?: number }) {
      return this.toBufferSync(codec, options);
    }
    async encode(codec: string, options?: number | { quality?: number }) {
      return this.encodeSync(codec, options);
    }
    async toDataURLAsync(codec?: string, options?: number | { quality?: number }) {
      return this.toDataURL(codec, options);
    }
    createPNGStream() {
      return Readable.from([this.toBufferSync('png')]);
    }
    createJPEGStream(options?: { quality?: number }) {
      return Readable.from([this.toBufferSync('jpeg', options)]);
    }
    get png() {
      return this.encode('png');
    }
    get jpg() {
      return this.encode('jpeg');
    }
  }
  return {
    ...geometry,
    Canvas,
    CanvasElement: Canvas,
    createCanvas: (w: number, h: number, type?: string) => new Canvas(w, h, type),
    CanvasRenderingContext2D: kit.WorkerContext,
    Image,
    Path2D,
    loadImage,
    ImageData: kit.ImageData,
    createImageData: (...args: unknown[]) => Reflect.construct(kit.ImageData, args),
    registerFont: (filename: string, { family }: { family: string }) =>
      register(readFileSync(filename), family),
    deregisterAllFonts: () => fonts.clear(),
    GlobalFonts: {
      register,
      registerFromPath: (filename: string, name: string) => register(readFileSync(filename), name),
    },
  };
}

// @canvas/image exposes Image objects rather than drawing contexts.
export function images() {
  async function imageFromBuffer(input: Uint8Array) {
    return loadImage(input);
  }
  async function imageFromImageData(data: ImageData) {
    const canvas = kit.MakeCanvas(data.width, data.height);
    try {
      canvas.getContext('2d')!.putImageData(data, 0, 0);
      return loadImage(canvas.toDataURL());
    } finally {
      canvas.dispose();
    }
  }
  function getImageData(image: Image) {
    if (!image.complete) return;
    const canvas = kit.MakeCanvas(image.naturalWidth, image.naturalHeight);
    try {
      const ctx = canvas.getContext('2d')!;
      ctx.drawImage(image.drawable() as unknown as CanvasImageSource, 0, 0);
      return ctx.getImageData(0, 0, image.naturalWidth, image.naturalHeight);
    } finally {
      canvas.dispose();
    }
  }
  return { Image, default: Image, imageFromBuffer, imageFromImageData, getImageData };
}
