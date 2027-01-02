import png = require('fast-png');
import jpeg = require('jpeg-js');
import colors = require('color-string');
import Bytes = require('../buffer.cjs');

type Color = string | { r: number; g: number; b: number; alpha?: number };
type Shape = { width: number; height: number; channels: number };
type Image = Shape & { data: Uint8Array };
type Fit = 'cover' | 'contain' | 'inside' | 'outside' | 'fill';
type Kernel = 'nearest' | 'linear' | 'lanczos2' | 'lanczos3';
type Resize = {
  width?: number | null;
  height?: number | null;
  fit?: Fit;
  background?: Color;
  kernel?: Kernel;
  withoutEnlargement?: boolean;
  withoutReduction?: boolean;
  position?: string | number;
};

// A single uncompressed RGBA image can otherwise exhaust a Worker before
// the first operation. Validate the PNG header before allocating its pixels.
const maxPixels = 8 * 1024 * 1024;
function dimensions(width: number, height: number) {
  if (
    !Number.isSafeInteger(width) ||
    !Number.isSafeInteger(height) ||
    width < 1 ||
    height < 1 ||
    width > 32768 ||
    height > 32768 ||
    width * height > maxPixels
  )
    throw new RangeError('Invalid image dimensions or image exceeds the Worker pixel limit');
}

const byte = (x: number) => Math.min(255, Math.max(0, Math.round(x)));
function color(c: Color) {
  const channels =
    typeof c === 'string' ? colors.default.get.rgb(c) : [c.r, c.g, c.b, c.alpha ?? 1];
  if (!channels || !channels.every(Number.isFinite))
    throw new TypeError('Expected a CSS RGB colour');
  return [byte(channels[0]), byte(channels[1]), byte(channels[2]), byte((channels[3] ?? 1) * 255)];
}

function create({ width, height, channels, background }: Shape & { background: Color }): Image {
  dimensions(width, height);
  if (channels !== 3 && channels !== 4) throw new RangeError('Expected 3 or 4 channels');
  const pixel = color(background).slice(0, channels);
  const data = new Uint8Array(width * height * channels);
  for (let i = 0; i < data.length; i += channels) data.set(pixel, i);
  return { width, height, channels, data };
}

function decode(input: Uint8Array, raw?: Shape) {
  if (raw) {
    dimensions(raw.width, raw.height);
    if (
      ![1, 2, 3, 4].includes(raw.channels) ||
      raw.width * raw.height * raw.channels !== input.byteLength
    )
      throw new RangeError('Invalid raw image length or channel count');
    return { ...raw, format: 'raw' as const, data: input };
  }
  if (input.length >= 24 && png.hasPngSignature(input)) {
    const header = new DataView(input.buffer, input.byteOffset, input.byteLength);
    dimensions(header.getUint32(16), header.getUint32(20));
    const p = png.decode(input);
    if (!p.palette && p.depth < 8) throw new Error('Sub-byte greyscale PNG is not supported');
    const data = p.palette
      ? png.convertIndexedToRgb(p)
      : p.depth === 16
        ? Uint8Array.from(p.data, (n) => n >>> 8)
        : new Uint8Array(p.data.buffer, p.data.byteOffset, p.data.byteLength);
    return {
      width: p.width,
      height: p.height,
      channels: data.length / (p.width * p.height),
      format: 'png' as const,
      data,
    };
  }
  if (input[0] === 255 && input[1] === 216) {
    const image = jpeg.decode(input, {
      useTArray: true,
      formatAsRGBA: false,
      maxResolutionInMP: 8,
      maxMemoryUsageInMB: 64,
    });
    dimensions(image.width, image.height);
    return { ...image, channels: 3, format: 'jpeg' as const };
  }
  throw new Error('Expected a PNG, JPEG or raw pixel image in this Worker');
}

function convert(input: Image, channels: number, alpha = 255): Image {
  if (input.channels === channels) return input;
  const { width, height, data, channels: n } = input;
  const output = new Uint8Array(width * height * channels);
  for (let i = 0, j = 0; i < data.length; i += n, j += channels) {
    const r = data[i],
      g = n < 3 ? r : data[i + 1],
      b = n < 3 ? r : data[i + 2];
    if (channels < 3) output[j] = byte(0.2126 * r + 0.7152 * g + 0.0722 * b);
    else {
      output[j] = r;
      output[j + 1] = g;
      output[j + 2] = b;
    }
    if (channels % 2 === 0) output[j + channels - 1] = n % 2 === 0 ? data[i + n - 1] : alpha;
  }
  return { width, height, channels, data: output };
}
function encode(image: Image, format: 'png' | 'jpeg' | 'raw', quality = 80, compression = 6) {
  if (format === 'raw') return Bytes.from(image.data);
  if (format === 'jpeg') return Bytes.from(jpeg.encode(convert(image, 4), quality).data);
  return Bytes.from(
    png.encode(
      { ...image, depth: 8 },
      { zlib: { level: compression as 0 | 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9 } },
    ),
  );
}

function crop(image: Image, left: number, top: number, width: number, height: number): Image {
  dimensions(width, height);
  if (
    !Number.isInteger(left) ||
    !Number.isInteger(top) ||
    left < 0 ||
    top < 0 ||
    left + width > image.width ||
    top + height > image.height
  )
    throw new RangeError('Extract area is outside the input image');
  const stride = image.channels * width;
  const data = new Uint8Array(stride * height);
  for (let y = 0; y < height; y++) {
    const offset = ((top + y) * image.width + left) * image.channels;
    data.set(image.data.subarray(offset, offset + stride), y * stride);
  }
  return { width, height, channels: image.channels, data };
}

// Map EXIF orientations directly to a destination stride. One pass works for
// every band count, including grayscale and transparent images.
function orient(image: Image, orientation: number): Image {
  if (orientation === 1) return image;
  const { width: w, height: h, channels, data: input } = image;
  const transpose = orientation >= 5;
  const width = transpose ? h : w;
  const height = transpose ? w : h;
  const dx = [2, 3, 6, 7].includes(orientation) ? -1 : 1;
  const dy = [3, 4, 7, 8].includes(orientation) ? -1 : 1;
  const data = new Uint8Array(input.length);
  for (let y = 0, i = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const u = transpose ? y : x;
      const v = transpose ? x : y;
      const col = dx === 1 ? u : width - 1 - u;
      const row = dy === 1 ? v : height - 1 - v;
      const offset = (row * width + col) * channels;
      for (let c = 0; c < channels; c++) data[offset + c] = input[i++];
    }
  }
  return { width, height, channels, data };
}

// Separable reconstruction with a wider filter footprint for reduction.
// Weight colour samples by alpha so transparent borders do not bleed.
function axis(input: Image, target: number, horizontal: boolean, kernel: Kernel): Image {
  const size = horizontal ? input.width : input.height;
  if (size === target) return input;
  const { channels: n } = input;
  const width = horizontal ? target : input.width,
    height = horizontal ? input.height : target;
  dimensions(width, height);
  const data = new Uint8Array(width * height * n);
  const scale = size / target;
  const factor = Math.max(1, scale);
  const radius = kernel === 'lanczos2' ? 2 : kernel === 'lanczos3' ? 3 : 1;
  const alpha = n % 2 === 0;
  const span = horizontal ? height : width;
  const sinc = (x: number) => (x === 0 ? 1 : Math.sin(Math.PI * x) / (Math.PI * x));
  const sums = new Float64Array(4);
  for (let i = 0; i < target; i++) {
    const center = (i + 0.5) * scale - 0.5;
    const nearest = kernel === 'nearest';
    const first = nearest ? Math.round(center) : Math.ceil(center - radius * factor);
    const end = nearest ? first : Math.floor(center + radius * factor);
    const weights = [];
    let total = 0;
    for (let k = first; k <= end; k++) {
      const x = (k - center) / factor;
      const w = nearest ? 1 : kernel === 'linear' ? 1 - Math.abs(x) : sinc(x) * sinc(x / radius);
      weights.push({ pos: Math.max(0, Math.min(k, size - 1)), w });
      total += w;
    }
    for (let j = 0; j < span; j++) {
      const dst = (horizontal ? j * width + i : i * width + j) * n;
      let denom = 0;
      sums.fill(0);
      for (const { pos, w } of weights) {
        const src = (horizontal ? j * size + pos : pos * width + j) * n;
        const weight = alpha ? w * input.data[src + n - 1] : w;
        denom += weight;
        for (let b = 0; b < n - Number(alpha); b++) sums[b] += input.data[src + b] * weight;
      }
      for (let b = 0; b < n - Number(alpha); b++)
        data[dst + b] = denom > 0 ? byte(sums[b] / denom) : 0;
      if (alpha) data[dst + n - 1] = byte(denom / total);
    }
  }
  return { width, height, channels: n, data };
}

function resize(image: Image, options: Resize) {
  const { fit = 'cover', kernel = 'lanczos3', position = 'centre' } = options;
  if (
    !['cover', 'contain', 'inside', 'outside', 'fill'].includes(fit) ||
    !['nearest', 'linear', 'lanczos2', 'lanczos3'].includes(kernel) ||
    !['centre', 'center', 0].includes(position)
  )
    throw new Error('Unsupported Worker resize option');
  const width =
    options.width ??
    Math.max(1, Math.round((image.width * (options.height ?? image.height)) / image.height));
  const height = options.height ?? Math.max(1, Math.round((image.height * width) / image.width));
  dimensions(width, height);
  const ratio = (fit === 'inside' || fit === 'contain' ? Math.min : Math.max)(
    width / image.width,
    height / image.height,
  );
  const constrain = (n: number, s: number) =>
    options.withoutEnlargement ? Math.min(n, s) : options.withoutReduction ? Math.max(n, s) : n;
  const w = constrain(
    fit === 'fill' ? width : Math.max(1, Math.round(image.width * ratio)),
    image.width,
  );
  const h = constrain(
    fit === 'fill' ? height : Math.max(1, Math.round(image.height * ratio)),
    image.height,
  );
  dimensions(w, h);
  // Do the axis with the smaller intermediate first.
  const horizontal = w * image.height < h * image.width;
  const scaled = axis(
    axis(image, horizontal ? w : h, horizontal, kernel),
    horizontal ? h : w,
    !horizontal,
    kernel,
  );
  if (fit === 'cover' && (w > width || h > height))
    return crop(
      scaled,
      Math.max(0, (w - width) >> 1),
      Math.max(0, (h - height) >> 1),
      Math.min(w, width),
      Math.min(h, height),
    );
  if (fit !== 'contain' || w > width || h > height || (w === width && h === height)) return scaled;
  const channels = scaled.channels % 2 === 0 ? 4 : 3;
  const out = create({ width, height, channels, background: options.background ?? 'black' });
  const pixels = convert(scaled, channels);
  const left = (width - w) >> 1,
    top = (height - h) >> 1;
  for (let y = 0; y < h; y++)
    out.data.set(
      pixels.data.subarray(y * w * channels, (y + 1) * w * channels),
      ((y + top) * width + left) * channels,
    );
  return out;
}
export = { color, create, decode, convert, encode, crop, orient, resize, dimensions };
