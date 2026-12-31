import { buffer } from 'node:stream/consumers';
import { promisify } from 'node:util';

import { LocalChild } from './child.js';
import { run, type Settings } from './node.js';
import { lookup, words } from './paths.js';
export { lookup };

type Output = string | Buffer;
type Callback = (error: Error | null, stdout: Output, stderr: Output) => void;
interface Options extends Settings {
  signal?: AbortSignal;
  encoding?: BufferEncoding | 'buffer' | null;
  shell?: boolean | string;
  detached?: boolean;
  stdio?: string | unknown[];
}
interface Command {
  file: string;
  args: string[];
  opts: Options;
}

function command(file: string, args: string[] | Options = [], options?: Options): Command {
  let argv = Array.isArray(args) ? args.map(String) : [];
  const opts = (Array.isArray(args) ? options : args) ?? {};
  if (opts.detached) throw new Error('Detached processes are unavailable');
  if (opts.signal?.aborted) throw opts.signal.reason;
  if ((file === 'sh' || file === '/bin/sh') && argv[0] === '-c' && argv.length === 2) {
    [file, ...argv] = words(argv[1]);
  } else if (opts.shell && !argv.length) {
    [file, ...argv] = words(file);
  }
  if (!lookup(file))
    throw Object.assign(new Error('Unknown Worker command: ' + file), {
      code: 'ENOENT',
      path: file,
      syscall: 'spawn',
    });
  return { file, args: argv, opts };
}

function convert(output: Buffer, encoding: Options['encoding']): Output {
  return !encoding || encoding === 'buffer' ? output : output.toString(encoding);
}

export function spawnSync(file: string, args?: string[] | Options, options?: Options) {
  try {
    const cmd = command(file, args, options);
    const result = run(cmd.args, cmd.opts);
    const stdout = convert(result.stdout, cmd.opts.encoding);
    const stderr = convert(result.stderr, cmd.opts.encoding);
    return { status: result.status, signal: null, stdout, stderr, output: [null, stdout, stderr] };
  } catch (error) {
    return {
      error: error as Error,
      status: null,
      signal: null,
      stdout: null,
      stderr: null,
      output: null,
    };
  }
}

export class ChildProcess extends LocalChild {
  spawnfile = '';
  spawnargs: string[] = [];
  ref() {
    return this;
  }
  unref() {
    return this;
  }
}

export function spawn(file: string, args?: string[] | Options, options?: Options) {
  const child = new ChildProcess();
  let cmd: Command;
  try {
    cmd = command(file, args, options);
  } catch (error) {
    queueMicrotask(() => {
      child.stdin.destroy();
      child.stdout.end();
      child.stderr.end();
      child.emit('error', error);
      child.emit('close', -1, null);
    });
    return child;
  }
  child.spawnfile = cmd.file;
  child.spawnargs = [cmd.file, ...cmd.args];
  const abort = () => child.kill();
  cmd.opts.signal?.addEventListener('abort', abort, { once: true });
  child.once('close', () => cmd.opts.signal?.removeEventListener('abort', abort));
  child.start(async (current) => {
    // A wrapper may await the spawn event before installing close listeners.
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    if (current.killed) return 1;
    const opts = { ...cmd.opts };
    if (cmd.args[0] === '-' || (['-c', '--check'].includes(cmd.args[0]) && cmd.args[1] === '-')) {
      const stop = () => current.stdin.destroy(new Error('Worker command terminated'));
      current.controller.signal.addEventListener('abort', stop, { once: true });
      try {
        opts.input = await buffer(current.stdin);
      } finally {
        current.controller.signal.removeEventListener('abort', stop);
      }
    }
    const result = run(cmd.args, opts);
    if (result.stdout.length) current.stdout.write(result.stdout);
    if (result.stderr.length) current.stderr.write(result.stderr);
    return result.status;
  });
  return child;
}

function failure(file: string, status: number | null, stdout: Output, stderr: Output) {
  return Object.assign(new Error('Command failed: ' + file + '\n' + stderr), {
    code: status,
    status,
    stdout,
    stderr,
    signal: null,
  });
}
export function execFileSync(file: string, args?: string[] | Options, options?: Options) {
  const result = spawnSync(file, args, options);
  if (result.error) throw result.error;
  if (result.status !== 0) throw failure(file, result.status, result.stdout!, result.stderr!);
  return result.stdout;
}
export function execSync(text: string, options: Options = {}) {
  return execFileSync(text, [], { ...options, shell: true });
}

export function execFile(
  file: string,
  args?: string[] | Options | Callback,
  options?: Options | Callback,
  callback?: Callback,
) {
  const cb = typeof args === 'function' ? args : typeof options === 'function' ? options : callback;
  const opts: Options = {
    encoding: 'utf8',
    ...(args && !Array.isArray(args) && typeof args === 'object'
      ? args
      : typeof options === 'object'
        ? options
        : {}),
  };
  const child = spawn(file, Array.isArray(args) ? args : [], opts);
  const stdout: Buffer[] = [],
    stderr: Buffer[] = [];
  let failed: Error | undefined;
  child.on('error', (e) => {
    failed = e;
  });
  child.stdout.on('data', (data) => stdout.push(data));
  child.stderr.on('data', (data) => stderr.push(data));
  child.once('close', (status: number | null) => {
    const out = convert(Buffer.concat(stdout), opts.encoding);
    const err = convert(Buffer.concat(stderr), opts.encoding);
    cb?.(failed ?? (status === 0 ? null : failure(file, status, out, err)), out, err);
  });
  return child;
}
export function exec(text: string, options?: Options | Callback, callback?: Callback) {
  return execFile(
    text,
    [],
    { ...(typeof options === 'object' ? options : {}), shell: true },
    typeof options === 'function' ? options : callback,
  );
}

for (const fn of [exec, execFile]) {
  Object.defineProperty(fn, promisify.custom, {
    value: (...args: unknown[]) => {
      let child: ChildProcess | undefined;
      const promise = new Promise((resolve, reject) => {
        const cb: Callback = (error, stdout, stderr) =>
          error ? reject(error) : resolve({ stdout, stderr });
        child = Reflect.apply(fn, null, [...args, cb]);
      });
      return Object.assign(promise, { child });
    },
  });
}
export function quote(value: unknown) {
  return "'" + String(value).replaceAll("'", "'\\''") + "'";
}
export default { quote, ChildProcess, spawn, spawnSync, exec, execSync, execFile, execFileSync };
