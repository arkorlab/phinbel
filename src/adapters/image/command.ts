import { readFileSync, writeFileSync } from 'node:fs';
import { extname } from 'node:path';
import { PassThrough, Readable } from 'node:stream';
import { buffer } from 'node:stream/consumers';

import { info } from '../pdf/engine.js';
import { raster } from '../pdf/render.js';
import pixels from './pixels.cjs';

type Image = Parameters<typeof pixels.encode>[0];
type Source = { sourceBuffer?: Buffer; sourceStream?: Readable; bufferStream?: boolean };
type Callback = (
  error: unknown,
  output?: string | Readable,
  stderr?: string | Readable,
  command?: string,
) => void;
type Job = Source & { _in: unknown[]; _out: unknown[]; _options?: { appPath?: string } };

function resize(image: Image, value: string) {
  const geometry = /^(\d*)(?:x(\d*))?([!^<>]?)$/.exec(value);
  if (!geometry || !(geometry[1] || geometry[2]))
    throw new Error('Unsupported resize geometry: ' + value);
  const [, width, height, mode] = geometry;
  return pixels.resize(image, {
    width: width ? Number(width) : undefined,
    height: height ? Number(height) : undefined,
    fit: mode === '!' ? 'fill' : mode === '^' ? 'outside' : 'inside',
    withoutEnlargement: mode === '>',
    withoutReduction: mode === '<',
  });
}

function crop(image: Image, value: string) {
  const geometry = /^(\d+)x(\d+)(?:\+(\d+)\+(\d+))?$/.exec(value);
  if (!geometry) throw new Error('Unsupported crop geometry: ' + value);
  return pixels.crop(
    image,
    Number(geometry[3] ?? 0),
    Number(geometry[4] ?? 0),
    Number(geometry[1]),
    Number(geometry[2]),
  );
}

// pdf2pic pipes one Readable into several concurrent conversions. Multiple
// async iterators would divide the stream instead of broadcasting each byte.
const pending = new WeakMap<Readable, Promise<Buffer>>();
async function read(input: string, source: Source) {
  if (!/^(?:[a-z]+:)?-$/i.test(input)) return readFileSync(input);
  if (source.sourceBuffer) return source.sourceBuffer;
  if (!source.sourceStream) throw new Error('Missing input data');
  const stream = source.sourceStream;
  let active = pending.get(stream);
  if (!active) {
    active = buffer(stream).finally(() => pending.delete(stream));
    pending.set(stream, active);
  }
  const result = await active;
  if (source.bufferStream) source.sourceBuffer = result;
  return result;
}

// A bulk conversion can schedule many pages simultaneously. Avoid holding
// a PDFium heap for every page of the same input buffer at once.
const renders = new WeakMap<Uint8Array, Promise<void>>();
async function page(data: Uint8Array, index: number, dpi: number) {
  const prior = renders.get(data) ?? Promise.resolve();
  const next = prior.then(() => raster(data, index, dpi));
  const done = next.then(
    () => {},
    () => {},
  );
  renders.set(data, done);
  try {
    return await next;
  } finally {
    if (renders.get(data) === done) renders.delete(data);
  }
}

type Description = { width: number; height: number; format: string; bytes: number };
function describe(image: Description, pattern: string | undefined, page: number) {
  const { width, height, format, bytes } = image;
  if (pattern === undefined)
    return [
      'Image: input',
      '  Format: ' + format,
      '  Geometry: ' + width + 'x' + height,
      '  Depth: 8',
      '  Filesize: ' + bytes + 'B',
      '',
    ].join('\n');
  const fields: Record<string, string | number> = {
    '%': '%',
    w: width,
    h: height,
    m: format,
    b: bytes + 'B',
    p: page,
    q: 8,
  };
  return pattern.replace(/%(.)/g, (_, key) => {
    if (!Object.hasOwn(fields, key)) throw new Error('Unsupported identify field: %' + key);
    return String(fields[key]);
  });
}

// gm and imagemagick already collect arguments and shape their callbacks.
// Interpret just the supported image operations, never a shell command.
async function run(source: Source, command: string, argv: unknown[]) {
  const args = argv.map(String);
  const identify = command === 'identify';
  if (!identify && command !== 'convert')
    throw new Error('Unsupported image operation: ' + command);
  const destination = identify ? undefined : args.pop();
  let input: string | undefined, pattern: string | undefined, geometry: string | undefined;
  let dpi = 72,
    quality = 80,
    compression = 6;
  const operations: ((image: Image) => Image)[] = [];
  for (let i = 0; i < args.length; i++) {
    const key = args[i];
    const next = () => {
      if (++i >= args.length) throw new Error('Missing argument: ' + key);
      return args[i];
    };
    switch (key) {
      case '-format':
        pattern = next();
        break;
      case '-ping':
      case '-verbose':
      case '-strip':
        break;
      case '-resize':
      case '-scale':
      case '-thumbnail': {
        const value = next();
        operations.push((image) => resize(image, value));
        break;
      }
      case '-crop': {
        const value = next();
        operations.push((image) => crop(image, value));
        break;
      }
      case '-size':
        geometry = next();
        break;
      case '-density':
        dpi = Number(next().split('x')[0]);
        break;
      case '-units': {
        const units = next();
        if (units === 'PixelsPerCentimeter') dpi *= 2.54;
        else if (units !== 'PixelsPerInch') throw new Error('Unsupported density units: ' + units);
        break;
      }
      case '-quality':
        quality = Number(next());
        break;
      case '-compress': {
        const mode = next();
        if (!/^(jpeg|zip|none)$/i.test(mode)) throw new Error('Unsupported compression: ' + mode);
        if (mode.toLowerCase() === 'none') compression = 0;
        break;
      }
      case '-set':
        if (next() !== 'option:filter:blur' || next() !== '0.8')
          throw new Error('Unsupported filter options');
        break;
      case '-filter':
        if (!/^(Lagrange|Lanczos)$/i.test(next())) throw new Error('Unsupported resize filter');
        break;
      default:
        if (input !== undefined || (key.startsWith('-') && !/^-(\[\d+\])?$/.test(key)))
          throw new Error('Unsupported image argument: ' + key);
        input = key;
    }
  }
  if (!input) throw new Error('An image is required');
  const frame = /\[(\d+)\]$/.exec(input);
  const index = frame ? Number(frame[1]) : 0;
  let image: Image,
    bytes = 0,
    format = 'png';
  if (input.startsWith('xc:') && geometry) {
    const [width, height] = geometry.split('x').map(Number);
    image = pixels.create({ width, height, channels: 4, background: input.slice(3) });
  } else {
    const data = await read(frame ? input.slice(0, frame.index) : input, source);
    bytes = data.length;
    if (Buffer.from(data.subarray(0, 5)).toString('ascii') === '%PDF-') {
      if (identify && pattern === '%p ' && !frame) {
        const count = Number((await info(data)).Pages);
        return Array.from({ length: count }, (_, i) => String(i + 1)).join(' ');
      }
      image = await page(data, index, dpi);
      format = 'pdf';
    } else {
      if (index !== 0) throw new RangeError('Image has a single frame');
      const decoded = pixels.decode(data);
      format = decoded.format;
      image = decoded;
    }
  }
  if (identify)
    return describe({ ...image, bytes, format: format.toUpperCase() }, pattern, index + 1);
  for (const step of operations) image = step(image);
  if (!destination) throw new Error('An output is required');
  const tag = /^([a-z]+):(.+)$/i.exec(destination);
  const path = tag ? tag[2] : destination;
  const output = (tag?.[1] || extname(path).slice(1) || format)
    .toLowerCase()
    .replace(/^jpg$/, 'jpeg');
  if (output !== 'png' && output !== 'jpeg') throw new Error('Expected PNG or JPEG output');
  if (!Number.isFinite(quality) || quality < 0 || quality > 100)
    throw new RangeError('Invalid quality');
  if (output === 'png' && quality <= 9) compression = Math.round(quality);
  const result = Buffer.from(pixels.encode(image, output, quality, compression));
  if (path === '-') return result;
  writeFileSync(path, result);
  return '';
}

export function gm(this: Job, args: unknown[], collect: boolean, callback: Callback) {
  const op = String(args[0]),
    description = args.join(' ');
  if (op !== 'identify') {
    this._in = [];
    this._out = [];
  }
  const task = this._options?.appPath
    ? Promise.reject(new Error('External image executables require a host'))
    : run(this, op, args.slice(1));
  task.then(
    (output) => {
      if (collect)
        callback.call(
          this,
          null,
          typeof output === 'string' ? output : output.toString('binary'),
          '',
          description,
        );
      else callback.call(this, null, Readable.from([output]), Readable.from([]), description);
    },
    (error) => callback.call(this, error),
  );
  return this;
}

// The input stream is part of the wrapper's in-memory convert API.
export function imagemagick(file: string, args: unknown[], options: unknown, callback: Callback) {
  const stdin = new PassThrough();
  run({ sourceStream: stdin }, file, args).then(
    (data) => callback(null, typeof data === 'string' ? data : data.toString('binary'), ''),
    (error) => callback(error),
  );
  return { stdin };
}
