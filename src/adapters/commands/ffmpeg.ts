import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, extname, join, resolve } from 'node:path';
import { PassThrough } from 'node:stream';
import { buffer } from 'node:stream/consumers';

import initialize from '@ffmpeg/core';

import { LocalChild } from './child.js';

type Tool = 'ffmpeg' | 'ffprobe';
interface Core {
  calledRun: boolean;
  setLogger(fn: (event: { type: string; message: string }) => void): void;
  exec(...args: string[]): number;
  ffprobe(...args: string[]): number;
  FS: {
    mkdirTree(path: string): void;
    writeFile(path: string, bytes: Uint8Array): void;
    readFile(path: string): Uint8Array;
  };
}
interface Options {
  cwd?: string;
  encoding?: BufferEncoding;
  stdio?: Array<string | number>;
}

// The two entry points share a single linked Wasm file. This path refers
// to real module bytes in /bundle, not an OS executable or a temporary stub.
function modulePath() {
  const names = readdirSync('/bundle', { recursive: true, encoding: 'utf8' }).filter((name) =>
    /(?:^|\/)ffmpeg-core(?:-[\w]+)?\.wasm$/.test(name),
  );
  if (names.length !== 1) throw new Error('Expected one linked FFmpeg Wasm module');
  return join('/bundle', names[0]);
}
function pipe(arg: string, standard: number) {
  if (arg === '-' || arg === 'pipe:') return standard;
  const match = /^pipe:(\d+)$/.exec(arg);
  if (match) return Number(match[1]);
}
function suffix(arg: string) {
  const ext = extname(arg);
  return /^\.[a-z0-9]{1,16}$/i.test(ext) ? ext : '';
}
function local(cwd: string, arg: string) {
  if (!arg || /^[a-z][\w+.-]*:/i.test(arg)) throw new Error('Only local media files are supported');
  return resolve(cwd, arg);
}
function kind(command: string, args: string[]): Tool {
  if (command === 'ffprobe' || command === 'ffmpeg') return command;
  if (command?.endsWith('.wasm') && command === modulePath())
    return args.some((a) => a.startsWith('-show_')) ? 'ffprobe' : 'ffmpeg';
  throw new Error('External media executables are unavailable');
}
function inputIndices(probe: boolean, args: string[]) {
  const inputs = [];
  for (let i = 0; i < args.length - 1; i++)
    if (args[i] === '-i' && args[i - 1] !== 'lavfi') inputs.push(i + 1);
  if (probe && !inputs.length) inputs.push(args.length - 1);
  return inputs;
}

function run(command: string, args: string[], cwd: string, pipes = new Map<number, Buffer>()) {
  const tool = kind(command, args);
  const probe = tool === 'ffprobe';
  const listing = args.some((arg) =>
    [
      '-version',
      '-formats',
      '-encoders',
      '-decoders',
      '-codecs',
      '-filters',
      '-protocols',
      '-pix_fmts',
      '-muxers',
      '-demuxers',
      '-buildconf',
      '-h',
    ].includes(arg),
  );
  const argv = args.slice();
  const stdout: string[] = [],
    stderr: string[] = [];
  // No shared MEMFS, argument buffers or global FFmpeg state across calls.
  // The Emscripten initializer uses a synchronous WebAssembly.Instance.
  const core = {} as Core;
  initialize(core).catch(() => {});
  if (!core.calledRun) throw new Error('FFmpeg Wasm failed to initialize');
  core.setLogger(({ type, message }) => (type === 'stdout' ? stdout : stderr).push(message));
  let out: string | undefined, destination: string | undefined;
  if (!listing) {
    for (const i of inputIndices(probe, args)) {
      const input = argv[i];
      const fd = pipe(input, 0);
      const bytes = fd === undefined ? readFileSync(local(cwd, input)) : pipes.get(fd);
      if (!bytes) throw new Error('Missing media input pipe');
      const path = fd === undefined ? local(cwd, input) : '/tmp/source-' + i + suffix(input);
      if (path.startsWith('/tmp/') || path.startsWith('/bundle/')) core.FS.mkdirTree(dirname(path));
      else throw new Error('Expected a file under /tmp or /bundle');
      core.FS.writeFile(path, bytes);
      argv[i] = path;
    }
    if (probe) {
      if (args.includes('-o')) throw new Error('The wrapper controls FFprobe output');
      out = '/metadata.txt';
      argv.unshift('-o', out);
    } else {
      if (!args.includes('-i')) throw new Error('Missing FFmpeg input');
      destination = args.at(-1)!;
      if (
        !destination ||
        destination.includes('%') ||
        (destination.startsWith('-') && destination !== '-')
      )
        throw new Error('Expected a single media output');
      out = '/result' + suffix(destination);
      argv[argv.length - 1] = out;
    }
  }
  const status = probe ? core.ffprobe(...argv) : core.exec(...argv.filter((a) => a !== '-n'));
  let data = Buffer.from(stdout.map((line) => line + '\n').join(''));
  let fd = 1;
  if (!status && out) {
    const bytes = core.FS.readFile(out);
    if (destination !== undefined && pipe(destination, 1) === undefined) {
      writeFileSync(local(cwd, destination), bytes, { flag: args.includes('-n') ? 'wx' : 'w' });
    } else {
      fd = destination === undefined ? 1 : pipe(destination, 1)!;
      data = Buffer.from(bytes);
    }
  }
  return {
    status,
    stdout: data,
    stderr: Buffer.from(stderr.map((line) => line + '\n').join('')),
    fd,
  };
}

export function spawn(command: string, args: string[], options: Options = {}) {
  const child = new LocalChild();
  if (Array.isArray(options.stdio)) {
    if (options.stdio.length > 32) throw new RangeError('Too many media pipes');
    while (child.stdio.length < options.stdio.length) child.stdio.push(new PassThrough());
  }
  return child.start(async () => {
    const values = args.map(String);
    const pipes = new Map<number, Buffer>();
    try {
      const probe = kind(command, values) === 'ffprobe';
      await Promise.all(
        inputIndices(probe, values).map(async (i) => {
          const fd = pipe(values[i], 0);
          if (fd !== undefined) {
            if (!child.stdio[fd]) throw new Error('Unknown media input pipe');
            pipes.set(fd, await buffer(child.stdio[fd]));
          }
        }),
      );
      if (child.killed) return 1;
      const result = run(command, values, options.cwd ?? process.cwd(), pipes);
      if (result.stdout.length) child.stdio[result.fd].write(result.stdout);
      if (result.stderr.length) child.stderr.write(result.stderr);
      return result.status;
    } finally {
      for (let fd = 3; fd < child.stdio.length; fd++) if (!pipes.has(fd)) child.stdio[fd].end();
    }
  });
}
export function spawnSync(command: string, args: string[], options: Options = {}) {
  const result = run(command, args.map(String), options.cwd ?? process.cwd());
  const text = (value: Buffer) => (options.encoding ? value.toString(options.encoding) : value);
  return { status: result.status, stdout: text(result.stdout), stderr: text(result.stderr) };
}
export function installer(tool: Tool) {
  let version: string | undefined;
  return {
    get path() {
      return modulePath();
    },
    get version() {
      if (version) return version;
      const data = run(tool, ['-version'], process.cwd()).stdout.toString();
      version = /\bversion\s+(\S+)/.exec(data)?.[1];
      if (!version) throw new Error('Cannot determine the linked ' + tool + ' version');
      return version;
    },
    url: 'https://github.com/ffmpegwasm/ffmpeg.wasm',
  };
}
