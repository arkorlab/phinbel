import { readdirSync } from 'node:fs';
import { join } from 'node:path';

import wasm from '@ffmpeg/core/wasm';

// The two entry points share a single linked Wasm file. This path refers
// to real module bytes in /bundle, not an OS executable or a temporary stub.
export function modulePath() {
  if (!(wasm instanceof WebAssembly.Module)) throw new Error('Expected a compiled FFmpeg module');
  const names = readdirSync('/bundle', { recursive: true, encoding: 'utf8' }).filter((name) =>
    /(?:^|\/)ffmpeg-core(?:-[\w]+)?\.wasm$/.test(name),
  );
  if (names.length !== 1) throw new Error('Expected one linked FFmpeg Wasm module');
  return join('/bundle', names[0]);
}

export function installer(tool: 'ffmpeg' | 'ffprobe') {
  return {
    get path() {
      return modulePath();
    },
    version: require('../portable/ffmpeg-versions.cjs')[tool] as string,
    url: 'https://github.com/ffmpegwasm/ffmpeg.wasm',
  };
}
