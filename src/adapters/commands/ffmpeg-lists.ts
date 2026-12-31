import { spawn as execute } from './ffmpeg.js';

// Only ffmpeg and fluent-ffmpeg query the linked engine's capabilities.
// Keep the tables out of FFprobe, the installers and stream-only builds.
export const spawn: typeof execute = (command, args, options) =>
  execute(command, args, options, require('../portable/ffmpeg-lists.cjs'));
