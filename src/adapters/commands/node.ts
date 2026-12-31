import { readFileSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { format } from 'node:util';

import { parse } from 'acorn';

import { graph } from '../modules/load.js';
import { node } from './paths.js';

export interface Settings {
  cwd?: string | URL;
  env?: Record<string, string | undefined>;
  input?: string | Uint8Array;
  maxBuffer?: number;
}

// A trusted, synchronous script in this isolate. The interpreter keeps
// CommonJS module caches and console output local to this invocation.
// It is neither a separate process nor a sandbox for untrusted input.
export function run(args: string[], options: Settings) {
  const out: Buffer[] = [],
    err: Buffer[] = [];
  let code = 0;
  const exit = {};
  function sink(target: Buffer[]) {
    let length = 0;
    function write(data: string | Uint8Array, encoding?: BufferEncoding) {
      const bytes = typeof data === 'string' ? Buffer.from(data, encoding) : Buffer.from(data);
      if ((length += bytes.byteLength) > (options.maxBuffer ?? 8 * 1024 ** 2))
        throw new RangeError('Worker command output exceeds maxBuffer');
      target.push(bytes);
      return true;
    }
    return { write, log: (...values: unknown[]) => write(format(...values) + '\n'), isTTY: false };
  }
  const stdout = sink(out),
    stderr = sink(err);
  try {
    const cwd =
      options.cwd instanceof URL ? fileURLToPath(options.cwd) : resolve(options.cwd ?? '.');
    if (!statSync(cwd).isDirectory()) throw new Error('Expected a directory: ' + cwd);
    let index = 0;
    const flag = args[index++];
    if (flag === '--version' || flag === '-v') stdout.log(process.version);
    else {
      const print = flag === '-p' || flag === '--print';
      const evaluate = flag === '-e' || flag === '--eval' || print;
      const check = flag === '-c' || flag === '--check';
      const input = evaluate || check || flag === '--' ? args[index++] : flag;
      if (input === undefined) throw new Error('A script or expression is required');
      if (!evaluate && input.startsWith('-') && input !== '-' && flag !== '--')
        throw new Error('Unsupported node option: ' + input);
      const stdin = input === '-' && !evaluate;
      const filename = resolve(cwd, evaluate ? '[eval]' : stdin ? '[stdin]' : input);
      const source = evaluate
        ? input
        : stdin
          ? Buffer.from(options.input ?? '').toString()
          : readFileSync(filename, 'utf8');
      if (check) {
        parse(source, { ecmaVersion: 'latest', sourceType: 'module', allowHashBang: true });
      } else {
        const childConsole = {
          log: stdout.log,
          info: stdout.log,
          debug: stdout.log,
          error: stderr.log,
          warn: stderr.log,
        };
        const childProcess = {
          argv: [node, ...(evaluate ? [] : [stdin ? '-' : filename]), ...args.slice(index)],
          argv0: 'node',
          execPath: node,
          execArgv: evaluate ? [flag, input] : [],
          env: { ...(options.env ?? process.env) },
          version: process.version,
          versions: { ...process.versions },
          platform: process.platform,
          arch: process.arch,
          cwd: () => cwd,
          stdout,
          stderr,
          exitCode: 0,
          exit(value?: number) {
            code = value ?? this.exitCode;
            throw exit;
          },
        };
        const unavailable = () => {
          throw new Error('Only synchronous scripts can run as Worker commands');
        };
        const timers = {
          setTimeout: unavailable,
          setInterval: unavailable,
          setImmediate: unavailable,
        };
        const runtime = graph({
          typescript: true,
          globals: {
            process: childProcess,
            console: childConsole,
            ...timers,
            queueMicrotask: unavailable,
            fetch: unavailable,
          },
          bindings: {
            process: childProcess,
            'node:process': childProcess,
            console: childConsole,
            'node:console': childConsole,
            timers,
            'node:timers': timers,
            'timers/promises': timers,
            'node:timers/promises': timers,
          },
        });
        const result = runtime.evaluate(
          print ? 'module.exports=(\n' + source + '\n);' : source,
          filename,
        );
        if (print) stdout.log(result);
        code = childProcess.exitCode;
      }
    }
  } catch (error) {
    if (error !== exit) {
      code = 1;
      err.push(Buffer.from(String(error) + '\n'));
    }
  }
  return {
    status: Number.isInteger(code) ? code & 255 : 1,
    stdout: Buffer.concat(out),
    stderr: Buffer.concat(err),
  };
}
