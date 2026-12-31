import { readFile, writeFile } from 'node:fs/promises';
import { extname } from 'node:path';

import decoder, { type WebPModule as Decoder } from '@jsquash/webp/codec/dec/webp_dec.js';
import dec from '@jsquash/webp/codec/dec/webp_dec.wasm';
import encoder, { type WebPModule as Encoder } from '@jsquash/webp/codec/enc/webp_enc.js';
import enc from '@jsquash/webp/codec/enc/webp_enc.wasm';
import { defaultOptions } from '@jsquash/webp/meta.js';
import { initEmscriptenModule } from '@jsquash/webp/utils.js';
import { imageSize } from 'image-size';

import pixels from './pixels.cjs';

function tokens(options = '') {
  return options.trim().split(/\s+/).filter(Boolean);
}

export async function buffer2webpbuffer(data: Uint8Array, _type: string, options?: string) {
  const argv = tokens(options);
  const config = { ...defaultOptions };
  let image = pixels.convert(pixels.decode(data), 4);
  function number(min: number, max: number) {
    const n = Number(argv.shift());
    if (!Number.isFinite(n) || n < min || n > max)
      throw new RangeError('Invalid WebP option value');
    return n;
  }
  while (argv.length) {
    const key = argv.shift();
    switch (key) {
      case '-q':
        config.quality = number(0, 100);
        break;
      case '-alpha_q':
        config.alpha_quality = number(0, 100);
        break;
      case '-m':
        config.method = number(0, 6);
        break;
      case '-lossless':
        config.lossless = 1;
        break;
      case '-exact':
        config.exact = 1;
        break;
      case '-resize': {
        const width = number(0, 32768),
          height = number(0, 32768);
        if (!width && !height) throw new Error('Expected a positive width or height');
        image = pixels.resize(image, {
          width: width || undefined,
          height: height || undefined,
          fit: 'fill',
        });
        break;
      }
      case '-quiet':
        break;
      default:
        throw new Error('Unsupported cwebp option: ' + key);
    }
  }
  const module = await initEmscriptenModule<Encoder>(encoder, enc);
  const bytes = module.encode(Uint8Array.from(image.data), image.width, image.height, config);
  if (!bytes) throw new Error('WebP encoding failed');
  return Buffer.from(bytes);
}

export async function str2webpstr(source: string, type: string, options?: string) {
  return (await buffer2webpbuffer(Buffer.from(source, 'base64'), type, options)).toString('base64');
}

export async function cwebp(input: string, output: string, options?: string) {
  const result = await buffer2webpbuffer(await readFile(input), extname(input), options);
  await writeFile(output, result);
  return '';
}

export async function dwebp(input: string, output: string, options?: string) {
  const args = tokens(options);
  if (args.some((arg) => arg !== '-o' && arg !== '-quiet'))
    throw new Error('Expected PNG or JPEG output');
  const data = await readFile(input);
  const header = imageSize(data);
  if (header.type !== 'webp') throw new TypeError('Expected a WebP stream');
  pixels.dimensions(header.width, header.height);
  const module = await initEmscriptenModule<Decoder>(decoder, dec);
  const decoded = module.decode(Uint8Array.from(data));
  if (!decoded) throw new Error('WebP decoding failed');
  const { width, height } = decoded;
  const format = extname(output).slice(1).toLowerCase().replace(/^jpg$/, 'jpeg');
  if (format !== 'png' && format !== 'jpeg') throw new Error('Expected PNG or JPEG output');
  await writeFile(
    output,
    pixels.encode({ width, height, channels: 4, data: Uint8Array.from(decoded.data) }, format),
  );
  return '';
}

export default { buffer2webpbuffer, str2webpstr, cwebp, dwebp };
