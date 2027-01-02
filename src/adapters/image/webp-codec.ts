import decoder, { type WebPModule as Decoder } from '@jsquash/webp/codec/dec/webp_dec.js';
import dec from '@jsquash/webp/codec/dec/webp_dec.wasm';
import encoder, { type WebPModule as Encoder } from '@jsquash/webp/codec/enc/webp_enc.js';
import enc from '@jsquash/webp/codec/enc/webp_enc.wasm';
import { defaultOptions, type EncodeOptions } from '@jsquash/webp/meta.js';
import { initEmscriptenModule } from '@jsquash/webp/utils.js';
import { imageSize } from 'image-size';

import pixels from './pixels.cjs';

// Both binaries are linked below. Skip Emscripten's unused URL resolution
// when the legacy Worker module registry has no import.meta.url.
const moduleOptions = { locateFile: (file: string) => file };

export async function encodeWebP(
  input: Parameters<typeof pixels.convert>[0],
  config: Partial<EncodeOptions>,
) {
  const image = pixels.convert(input, 4);
  const module = await initEmscriptenModule<Encoder>(encoder, enc, moduleOptions);
  const bytes = module.encode(Uint8Array.from(image.data), image.width, image.height, {
    ...defaultOptions,
    ...config,
  });
  if (!bytes) throw new Error('WebP encoding failed');
  return Buffer.from(bytes);
}

// libwebp always decodes to RGBA. The original number of bands is recorded in
// the VP8X feature flags or bit 28 of the little-endian VP8L image header.
export async function decodeWebP(data: Uint8Array, preserveBands = false) {
  const header = imageSize(data);
  if (header.type !== 'webp') throw new TypeError('Expected a WebP stream');
  pixels.dimensions(header.width, header.height);
  const chunk = String.fromCharCode(...data.subarray(12, 16));
  if (chunk === 'VP8X' && data[20] & 2) throw new Error('Animated WebP is unavailable');
  const alpha = (chunk === 'VP8X' && data[20] & 16) || (chunk === 'VP8L' && data[24] & 16);
  const module = await initEmscriptenModule<Decoder>(decoder, dec, moduleOptions);
  const decoded = module.decode(Uint8Array.from(data));
  if (!decoded || header.width !== decoded.width || header.height !== decoded.height)
    throw new Error('WebP decoding failed');
  const { width, height } = decoded;
  const rgba = { width, height, channels: 4, data: Uint8Array.from(decoded.data) };
  return { ...(preserveBands && !alpha ? pixels.convert(rgba, 3) : rgba), format: 'webp' as const };
}
