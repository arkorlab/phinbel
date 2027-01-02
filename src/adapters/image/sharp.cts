import size = require('image-size');
import pixels = require('./pixels.cjs');

type Image = ReturnType<typeof pixels.create>;
type Create = Parameters<typeof pixels.create>[0];
type Resize = Parameters<typeof pixels.resize>[1];
type Raw = Parameters<typeof pixels.decode>[1];
type Input = string | Uint8Array | ArrayBuffer | { create: Create };
type Format = 'png' | 'jpeg' | 'webp' | 'raw';
type Webp = { quality?: number; alphaQuality?: number; lossless?: boolean; effort?: number };
type Source = Image & { format: Format; orientation?: number };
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

function filesystem() {
  const fs = globalThis.process?.getBuiltinModule?.('node:fs');
  if (!fs) throw new Error('Image files need the Worker filesystem.');
  return fs;
}

function fileFormat(file: string) {
  const format = /\.(png|jpe?g|webp)$/i.exec(file)?.[1].toLowerCase();
  if (format === 'jpg' || format === 'jpeg') return 'jpeg';
  if (format === 'webp' || format === 'png') return format;
  throw new Error('Unsupported output format ' + file);
}

// Compute luminance in linear light and return it to the sRGB transfer
// curve. Applying the same weights to encoded bytes darkens saturated colors.
function grayscale(image: Image): Image {
  if (image.channels < 3) return image;
  const { width, height, channels: bands, data: rgb } = image;
  const linear = Float64Array.from({ length: 256 }, (_, value) => {
    const n = value / 255;
    return n <= 0.04045 ? n / 12.92 : ((n + 0.055) / 1.055) ** 2.4;
  });
  const channels = bands === 4 ? 2 : 1;
  const data = new Uint8Array(width * height * channels);
  for (let i = 0, j = 0; i < rgb.length; i += bands, j += channels) {
    const y = 0.2126 * linear[rgb[i]] + 0.7152 * linear[rgb[i + 1]] + 0.0722 * linear[rgb[i + 2]];
    data[j] = Math.round(255 * (y <= 0.0031308 ? 12.92 * y : 1.055 * y ** (1 / 2.4) - 0.055));
    if (channels === 2) data[j + 1] = rgb[i + 3];
  }
  return { width, height, channels, data };
}

class Pipeline {
  #steps: Operation[] = [];
  #output?: Format;
  #quality = 80;
  #compression = 6;
  #webp: Webp = {};
  #auto = false;
  #angle = 0;
  #flip = false;
  #flop = false;
  #grayscale = false;
  #rotationAt?: number;
  #input: Input;
  #options: Options;
  constructor(input: Input, options: Options = {}) {
    if (!(
      input instanceof ArrayBuffer ||
      input instanceof Uint8Array ||
      typeof input === 'string' ||
      (input && typeof input === 'object' && 'create' in input)
    )) {
      throw new TypeError(
        'Worker image input must be a local path, PNG/JPEG/WebP bytes, raw pixels or create options',
      );
    }
    this.#input = input;
    this.#options = options;
  }
  async #source(metadata = false): Promise<Source> {
    const input = this.#input;
    let data: Uint8Array;
    if (typeof input === 'string') {
      const fs = filesystem();
      if (fs.statSync(input).size > 32 * 1024 * 1024)
        throw new RangeError('Input file exceeds the Worker image limit');
      data = fs.readFileSync(input);
    } else if (input instanceof ArrayBuffer) data = new Uint8Array(input);
    else if (input instanceof Uint8Array) data = input;
    else return { ...pixels.create(input.create), format: 'raw' };
    const webp =
      !this.#options.raw &&
      data.length >= 12 &&
      String.fromCharCode(...data.subarray(0, 4)) === 'RIFF' &&
      String.fromCharCode(...data.subarray(8, 12)) === 'WEBP';
    const image = webp
      ? await (await import('./webp-codec.js')).decodeWebP(data, true)
      : pixels.decode(data, this.#options.raw);
    if ((metadata || this.#auto) && (image.format === 'jpeg' || image.format === 'png')) {
      const tag = size.imageSize(data).orientation;
      if (tag && Number.isInteger(tag) && tag >= 1 && tag <= 8)
        return { ...image, orientation: tag };
    }
    return image;
  }
  clone() {
    const copy = new Pipeline(this.#input, this.#options);
    copy.#steps = this.#steps.slice();
    copy.#output = this.#output;
    copy.#quality = this.#quality;
    copy.#compression = this.#compression;
    copy.#webp = this.#webp;
    copy.#auto = this.#auto;
    copy.#angle = this.#angle;
    copy.#flip = this.#flip;
    copy.#flop = this.#flop;
    copy.#grayscale = this.#grayscale;
    copy.#rotationAt = this.#rotationAt;
    return copy;
  }
  metadata(callback?: (err: unknown, data?: object) => void) {
    return expand(
      this.#source(true).then(({ width, height, channels, format, orientation }) => {
        return {
          width,
          height,
          channels,
          format,
          space: channels < 3 ? 'b-w' : 'srgb',
          hasAlpha: channels % 2 === 0,
          depth: 'uchar',
          ...(orientation && { orientation }),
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
  autoOrient() {
    this.#auto = true;
    return this;
  }
  rotate(angle?: number) {
    if (angle === undefined) return this.autoOrient();
    if (!Number.isSafeInteger(angle) || angle % 90 !== 0)
      throw new RangeError('Worker rotation requires a multiple of 90 degrees');
    this.#angle = ((angle % 360) + 360) % 360;
    this.#rotationAt = this.#steps.length;
    return this;
  }
  flip(enabled = true) {
    this.#flip = enabled;
    return this;
  }
  flop(enabled = true) {
    this.#flop = enabled;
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
    this.#grayscale = enabled;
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
  webp({ quality = 80, alphaQuality = 100, lossless = false, effort = 4, ...other }: Webp = {}) {
    if (Object.keys(other).length) throw new TypeError('Unsupported Worker WebP option');
    if (
      !Number.isInteger(quality) ||
      quality < 1 ||
      quality > 100 ||
      !Number.isInteger(alphaQuality) ||
      alphaQuality < 0 ||
      alphaQuality > 100 ||
      !Number.isInteger(effort) ||
      effort < 0 ||
      effort > 6 ||
      typeof lossless !== 'boolean'
    )
      throw new RangeError('Invalid WebP encoder options');
    this.#webp = { quality, alphaQuality, lossless, effort };
    this.#output = 'webp';
    return this;
  }
  raw() {
    this.#output = 'raw';
    return this;
  }
  toFormat(format: string, options?: Webp & { compressionLevel?: number }) {
    switch (format) {
      case 'png':
        return this.png(options);
      case 'jpeg':
      case 'jpg':
        return this.jpeg(options);
      case 'webp':
        return this.webp(options);
      case 'raw':
        return this.raw();
      default:
        throw new Error('Unsupported Worker image format: ' + format);
    }
  }
  async #render(file?: string) {
    const format = this.#output ?? (file ? fileFormat(file) : undefined);
    if (file && format === 'raw') throw new Error('Unsupported output format ' + file);
    const source = await this.#source();
    const output = format ?? source.format;
    let image: Image = source;
    if (this.#auto && source.orientation) image = pixels.orient(image, source.orientation);
    const rotationAt = this.#rotationAt ?? this.#steps.length;
    for (let index = 0; index <= this.#steps.length; index++) {
      if (index === rotationAt) {
        // As in sharp, flips run before rotation regardless of call order.
        if (this.#flip || this.#flop)
          image = pixels.orient(image, this.#flip ? (this.#flop ? 3 : 4) : 2);
        if (this.#angle) image = pixels.orient(image, [1, 6, 3, 8][this.#angle / 90]);
      }
      if (index < this.#steps.length) image = this.#steps[index](image);
    }
    if (this.#grayscale) image = grayscale(image);
    const channels =
      this.#grayscale && output === 'raw'
        ? 1
        : output === 'jpeg' || image.channels % 2 === 1
          ? 3
          : 4;
    image = pixels.convert(image, channels);
    const { quality = 80, alphaQuality = 100, lossless = false, effort = 4 } = this.#webp;
    const data =
      output === 'webp'
        ? await (
            await import('./webp-codec.js')
          ).encodeWebP(image, {
            quality,
            alpha_quality: alphaQuality,
            lossless: Number(lossless),
            method: effort,
          })
        : pixels.encode(image, output, this.#quality, this.#compression);
    const info = {
      format: output,
      width: image.width,
      height: image.height,
      channels,
      size: data.length,
    };
    return { data, info };
  }
  toFile(file: string, callback?: (err: unknown, info?: object) => void) {
    const result = Promise.resolve().then(async () => {
      if (typeof file !== 'string' || !file) throw new Error('Missing output file path');
      if (typeof this.#input === 'string') {
        const path = process.getBuiltinModule('node:path');
        if (path.resolve(file) === path.resolve(this.#input))
          throw new Error('Cannot use same file for input and output');
      }
      const { data, info } = await this.#render(file);
      await filesystem().promises.writeFile(file, data);
      return info;
    });
    return expand(result, callback);
  }
  toBuffer(options?: Output | Callback, callback?: Callback) {
    const cb = typeof options === 'function' ? options : callback;
    const result = this.#render();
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
