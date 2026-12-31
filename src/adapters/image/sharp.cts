import pixels = require('./pixels.cjs');

type Image = ReturnType<typeof pixels.create>;
type Create = Parameters<typeof pixels.create>[0];
type Resize = Parameters<typeof pixels.resize>[1];
type Raw = Parameters<typeof pixels.decode>[1];
type Input = string | Uint8Array | ArrayBuffer | { create: Create };
type Format = 'png' | 'jpeg' | 'raw';
type Operation = (image: Image) => Image;
type Options = { raw?: Raw };
type Output = { resolveWithObject?: boolean };
type Callback = (err: unknown, data?: Buffer, info?: object) => void;

function expand<T>(result: Promise<T>, callback?: (err: unknown, value?: T) => void) {
  if (!callback) return result;
  result.then(
    (data) => callback(null, data),
    (error) => callback(error),
  );
}

class Pipeline {
  #source: () => Image & { format: Format };
  #steps: Operation[] = [];
  #output?: Format;
  #quality = 80;
  #compression = 6;
  #input: Input;
  #options: Options;
  constructor(input: Input, options: Options = {}) {
    this.#input = input;
    this.#options = options;
    if (input instanceof ArrayBuffer || input instanceof Uint8Array) {
      this.#source = () =>
        pixels.decode(input instanceof ArrayBuffer ? new Uint8Array(input) : input, options.raw);
    } else if (typeof input === 'string') {
      this.#source = () => {
        const fs = globalThis.process?.getBuiltinModule?.('node:fs');
        if (!fs) throw new Error('Reading an image file needs the Worker filesystem.');
        if (fs.statSync(input).size > 32 * 1024 * 1024)
          throw new RangeError('Input file exceeds the Worker image limit');
        return pixels.decode(fs.readFileSync(input), options.raw);
      };
    } else if (input && typeof input === 'object' && 'create' in input) {
      this.#source = () => ({ ...pixels.create(input.create), format: 'raw' as const });
    } else
      throw new TypeError(
        'Worker image input must be a local path, PNG/JPEG bytes, raw pixels or create options',
      );
  }
  clone() {
    const copy = new Pipeline(this.#input, this.#options);
    copy.#steps = this.#steps.slice();
    copy.#output = this.#output;
    copy.#quality = this.#quality;
    copy.#compression = this.#compression;
    return copy;
  }
  metadata(callback?: (err: unknown, data?: object) => void) {
    return expand(
      Promise.resolve().then(() => {
        const { width, height, channels, format } = this.#source();
        return {
          width,
          height,
          channels,
          format,
          space: channels < 3 ? 'b-w' : 'srgb',
          hasAlpha: channels % 2 === 0,
          depth: 'uchar',
        };
      }),
      callback,
    );
  }
  resize(width?: number | Resize | null, height?: number | null, options: Resize = {}) {
    const resize =
      width && typeof width === 'object' ? { ...width } : { ...options, width, height };
    this.#steps.push((image) => pixels.resize(image, resize));
    return this;
  }
  extract({
    left,
    top,
    width,
    height,
  }: {
    left: number;
    top: number;
    width: number;
    height: number;
  }) {
    this.#steps.push((image) => pixels.crop(image, left, top, width, height));
    return this;
  }
  ensureAlpha(alpha = 1) {
    if (!(alpha >= 0 && alpha <= 1)) throw new RangeError('Expected alpha between 0 and 1');
    this.#steps.push((image) =>
      pixels.convert(image, image.channels < 3 ? 2 : 4, Math.round(255 * alpha)),
    );
    return this;
  }
  removeAlpha() {
    this.#steps.push((image) => pixels.convert(image, image.channels < 3 ? 1 : 3));
    return this;
  }
  grayscale(enabled = true) {
    if (enabled)
      this.#steps.push((image) => pixels.convert(image, image.channels % 2 === 0 ? 2 : 1));
    return this;
  }
  greyscale(enabled = true) {
    return this.grayscale(enabled);
  }
  png({ compressionLevel = 6, ...other }: { compressionLevel?: number } = {}) {
    if (Object.keys(other).length) throw new TypeError('Unsupported Worker PNG option');
    if (!Number.isInteger(compressionLevel) || compressionLevel < 0 || compressionLevel > 9)
      throw new RangeError('Expected compressionLevel from 0 to 9');
    this.#compression = compressionLevel;
    this.#output = 'png';
    return this;
  }
  jpeg({ quality = 80, ...other } = {}) {
    if (Object.keys(other).length) throw new TypeError('Unsupported Worker JPEG option');
    if (!Number.isInteger(quality) || quality < 1 || quality > 100)
      throw new RangeError('Expected quality from 1 to 100');
    this.#quality = quality;
    this.#output = 'jpeg';
    return this;
  }
  raw() {
    this.#output = 'raw';
    return this;
  }
  toFormat(format: string, options?: { quality?: number; compressionLevel?: number }) {
    switch (format) {
      case 'png':
        return this.png(options);
      case 'jpeg':
      case 'jpg':
        return this.jpeg(options);
      case 'raw':
        return this.raw();
      default:
        throw new Error('Unsupported Worker image format: ' + format);
    }
  }
  toBuffer(options?: Output | Callback, callback?: Callback) {
    const cb = typeof options === 'function' ? options : callback;
    const result = Promise.resolve().then(() => {
      const source = this.#source();
      const image = this.#steps.reduce((input, step) => step(input), source as Image);
      const format = this.#output ?? (source.format === 'raw' ? 'png' : source.format);
      const data = pixels.encode(image, format, this.#quality, this.#compression);
      const info = {
        format,
        width: image.width,
        height: image.height,
        channels: format === 'jpeg' ? 3 : image.channels,
        size: data.length,
      };
      return { data, info };
    });
    if (cb)
      return void result.then(
        ({ data, info }) => cb(null, data, info),
        (err) => cb(err),
      );
    return typeof options === 'object' && options?.resolveWithObject
      ? result
      : result.then(({ data }) => data);
  }
}

function sharp(input: Input, options?: Options) {
  return new Pipeline(input, options);
}
sharp.prototype = Pipeline.prototype;
const fit = {
  cover: 'cover',
  contain: 'contain',
  inside: 'inside',
  outside: 'outside',
  fill: 'fill',
};
const kernel = { nearest: 'nearest', linear: 'linear', lanczos2: 'lanczos2', lanczos3: 'lanczos3' };
export = Object.assign(sharp, { fit, kernel });
