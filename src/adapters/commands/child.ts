import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';

// Event and pipe interface for in-process Worker tools. No OS PID, signals,
// networking, shell expansion, or process-wide changes are involved.
export class LocalChild extends EventEmitter {
  readonly stdin = new PassThrough();
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly stdio = [this.stdin, this.stdout, this.stderr];
  readonly controller = new AbortController();
  killed = false;
  exitCode: number | null = null;
  signalCode: string | null = null;
  kill(signal = 'SIGTERM') {
    if (this.exitCode !== null || this.killed) return false;
    this.killed = true;
    this.signalCode = signal;
    this.controller.abort();
    return true;
  }
  start(fn: (child: LocalChild) => number | Promise<number>) {
    queueMicrotask(async () => {
      this.emit('spawn');
      try {
        if (!this.killed) this.exitCode = await fn(this);
      } catch (error) {
        if (!this.killed)
          this.stderr.write((error instanceof Error ? error.message : String(error)) + '\n');
        this.exitCode = 1;
      }
      if (this.killed) this.exitCode = null;
      this.stdout.end();
      this.stderr.end();
      this.stdin.destroy();
      this.emit('exit', this.exitCode, this.signalCode);
      queueMicrotask(() => this.emit('close', this.exitCode, this.signalCode));
    });
    return this;
  }
}
