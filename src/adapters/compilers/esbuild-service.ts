import fs from 'node:fs';
import path from 'node:path';

type Callback = (error: unknown, value?: any) => void;
interface Channel {
  readFromStdout(data: Uint8Array): void;
  service: Record<string, (input: object) => void>;
}
interface Factory {
  (options: {
    writeToStdin(bytes: Uint8Array): void;
    isSync: boolean;
    hasFS: boolean;
    esbuild: object;
  }): Channel;
}
interface Go {
  argv: string[];
  run(instance: WebAssembly.Instance): Promise<void>;
  importObject: WebAssembly.Imports;
  _scheduledTimeouts: Map<number, ReturnType<typeof setTimeout>>;
}

// syscall.mapJSError panics on JS exceptions without a POSIX code.
function errno(error: unknown) {
  const code = (error as NodeJS.ErrnoException)?.code;
  return code && /^E[A-Z0-9]+$/.test(code)
    ? error
    : Object.assign(new Error(String(error), { cause: error }), {
        code: error instanceof TypeError ? 'EINVAL' : 'EIO',
      });
}

// Go uses callbacks for every filesystem call, including stdin. Queue their
// delivery until the current Wasm invocation returns. The protocol can then
// finish synchronously without re-entering Go or blocking the isolate.
function transport(enqueue: (job: () => void) => void, output: (chunk: Uint8Array) => void) {
  const input: Uint8Array[] = [];
  let awaiting: (() => void) | undefined;
  const files: Record<string, any> = { constants: fs.constants };
  for (const name of [
    'open',
    'close',
    'stat',
    'fstat',
    'lstat',
    'readdir',
    'readlink',
    'mkdir',
    'unlink',
    'rename',
    'truncate',
    'ftruncate',
    'rmdir',
    'fsync',
    'chmod',
    'fchmod',
    'symlink',
    'link',
    'utimes',
    'chown',
    'fchown',
    'lchown',
  ]) {
    files[name] = (...args: any[]) => {
      const cb = args.pop() as Callback;
      enqueue(() => {
        let result;
        try {
          const method = (fs as Record<string, any>)[name + 'Sync'];
          if (!method)
            throw Object.assign(new Error('Unsupported filesystem operation ' + name), {
              code: 'ENOSYS',
            });
          // Go probes C:\ to detect Windows. workerd parses this as a
          // URL and throws a TypeError without the errno Go expects.
          if ((name === 'stat' || name === 'lstat') && /^[a-z]:[\\/]/i.test(args[0]))
            throw Object.assign(new Error('No such drive'), { code: 'ENOENT' });
          result = method(...args);
        } catch (e) {
          cb(errno(e));
          return;
        }
        cb(null, result);
      });
    };
  }
  files.writeSync = (fd: number, data: Uint8Array) => {
    if (fd === 1) {
      const copy = data.slice();
      enqueue(() => output(copy));
    } else if (fd === 2) console.error(new TextDecoder().decode(data).trimEnd());
    else return fs.writeSync(fd, data);
    return data.length;
  };
  files.write = (
    fd: number,
    data: Uint8Array,
    offset: number,
    n: number,
    pos: number | null,
    cb: Callback,
  ) => {
    enqueue(() => {
      let count;
      try {
        count =
          fd === 1 || fd === 2
            ? files.writeSync(fd, data.subarray(offset, offset + n))
            : fs.writeSync(fd, data, offset, n, pos);
      } catch (e) {
        cb(errno(e));
        return;
      }
      cb(null, count);
    });
  };
  files.read = (
    fd: number,
    buf: Uint8Array,
    offset: number,
    n: number,
    pos: number | null,
    cb: Callback,
  ) => {
    const resume = () => {
      if (fd !== 0) {
        let count;
        try {
          count = fs.readSync(fd, buf, offset, n, pos);
        } catch (e) {
          cb(errno(e));
          return;
        }
        cb(null, count);
        return;
      }
      const chunk = input[0];
      const count = Math.min(n, chunk.byteLength);
      buf.set(chunk.subarray(0, count), offset);
      if (count === chunk.byteLength) input.shift();
      else input[0] = chunk.subarray(count);
      cb(null, count);
    };
    if (fd === 0 && !input.length) awaiting = resume;
    else enqueue(resume);
  };
  function send(chunk: Uint8Array) {
    input.push(chunk);
    if (awaiting) {
      const resume = awaiting;
      awaiting = undefined;
      enqueue(resume);
    }
  }
  return { files, send };
}

export function binding(
  binary: WebAssembly.Module,
  createChannel: Factory,
  esbuild: object,
  load: (scope: object) => void,
) {
  function run(sync: boolean, method: string, params: object, callback: Callback) {
    const jobs: (() => void)[] = [];
    let busy = true;
    let done = false;
    let go: Go | undefined;
    function finish(err: unknown, value?: unknown) {
      if (done) return;
      done = true;
      for (const id of go?._scheduledTimeouts.values() ?? []) clearTimeout(id);
      jobs.length = 0;
      callback(err, value);
    }
    function drain() {
      if (busy || done) return;
      busy = true;
      try {
        while (jobs.length) jobs.shift()!();
      } catch (error) {
        finish(error);
      } finally {
        busy = false;
      }
    }
    const io = transport(
      (job) => {
        if (!done) {
          jobs.push(job);
          drain();
        }
      },
      (chunk) => channel.readFromStdout(chunk),
    );
    const channel = createChannel({ writeToStdin: io.send, isSync: sync, hasFS: true, esbuild });
    // Each invocation gets fresh Go globals, file descriptors and timers.
    // No request-owned object is kept in a module-level service cache.
    const scope = Object.assign(Object.create(globalThis), {
      fs: io.files,
      path,
    });
    Object.defineProperty(scope, 'process', {
      value: { cwd: () => process.cwd(), pid: process.pid, ppid: process.ppid },
    });
    try {
      load(scope);
      go = new scope.Go() as Go;
      go.argv = ['esbuild', '--service=0.28.2'];
      go.run(new WebAssembly.Instance(binary, go.importObject)).then(() => {
        finish(new Error('esbuild exited before returning a result'));
      }, finish);
      channel.service[method]({
        refs: null,
        isTTY: false,
        defaultWD: process.cwd(),
        fs: {
          writeFile(_: unknown, cb: (path: null) => void) {
            cb(null);
          },
          readFile(_: unknown, cb: Callback) {
            cb(new Error('Unexpected filesystem response'));
          },
        },
        ...params,
        callback: finish,
      });
      busy = false;
      drain();
      if (sync && !done) finish(new Error('esbuild requires asynchronous execution'));
    } catch (e) {
      finish(e);
    }
  }
  const invoke = (method: string, params: object) =>
    new Promise((resolve, reject) => {
      run(false, method, params, (err, value) => (err ? reject(err) : resolve(value)));
    });
  function invokeSync(method: string, params: object) {
    let error: unknown, result: unknown;
    run(true, method, params, (e, value) => {
      error = e;
      result = value;
    });
    if (error) throw error;
    return result;
  }
  const meta = (metafile: unknown, options: unknown) => ({
    metafile: typeof metafile === 'string' ? metafile : JSON.stringify(metafile),
    options,
  });
  return {
    transform: (input: unknown, options = {}) =>
      invoke('transform', { callName: 'transform', input, options }),
    transformSync: (input: unknown, options = {}) =>
      invokeSync('transform', { callName: 'transformSync', input, options }),
    build: (options = {}) => invoke('buildOrContext', { callName: 'build', options }),
    buildSync: (options = {}) => invokeSync('buildOrContext', { callName: 'buildSync', options }),
    formatMessages: (messages: unknown, options: unknown) =>
      invoke('formatMessages', { callName: 'formatMessages', messages, options }),
    formatMessagesSync: (messages: unknown, options: unknown) =>
      invokeSync('formatMessages', { callName: 'formatMessagesSync', messages, options }),
    analyzeMetafile: (metafile: unknown, options: unknown) =>
      invoke('analyzeMetafile', { callName: 'analyzeMetafile', ...meta(metafile, options) }),
    analyzeMetafileSync: (metafile: unknown, options: unknown) =>
      invokeSync('analyzeMetafile', {
        callName: 'analyzeMetafileSync',
        ...meta(metafile, options),
      }),
    async context() {
      throw new Error('Persistent esbuild contexts cannot run in a Worker');
    },
    async initialize(
      options: { wasmModule?: WebAssembly.Module; wasmURL?: string; worker?: boolean } = {},
    ) {
      if (
        options.worker ||
        options.wasmURL ||
        (options.wasmModule && options.wasmModule !== binary)
      )
        throw new Error('The Worker uses its statically linked esbuild module');
    },
    async stop() {
      /* Calls do not leave a running service. */
    },
  };
}
