import type Events from 'node:events';

import { invalid, range } from '../../validation.js';
import { builtin } from '../builtin.js';
import { abortError, checkSignal } from '../common.js';
import { cursorTo, moveCursor, clearScreenDown, type Output } from './cursor.js';
import { source, type Input } from './input.js';
import { iterator } from './iterator.js';
import { keyDecoder, type Key } from './keys.js';

type Answer = (answer: string) => void;
type Completion = [string[], string];
type Completer = (
  line: string,
  callback: (error: Error | null, result: Completion) => void,
) => void | Completion | Promise<Completion>;
type Options = {
  input: Input;
  output?: Output;
  signal?: AbortSignal;
  terminal?: boolean;
  crlfDelay?: number;
  prompt?: string;
  history?: string[];
  historySize?: number;
  removeHistoryDuplicates?: boolean;
  tabSize?: number;
  escapeCodeTimeout?: number;
  completer?: Completer;
};
type Question = { signal?: AbortSignal };

function closedError() {
  return Object.assign(new Error('readline was closed'), { code: 'ERR_USE_AFTER_CLOSE' });
}

// An unhinted Worker can import portable readline alongside native fs.
// Both must use the same Interface when they select the same event emitter.
type Args = [input: Input | Options, output?: Output, completer?: Completer, terminal?: boolean];
interface BaseLines extends Events, AsyncIterable<string> {
  readonly input: Input;
  readonly closed: boolean;
  close(): void;
  pause(): this;
  resume(): this;
}
export interface Lines extends BaseLines {
  question(query: string, answer: Answer): void;
  question(query: string, options: Question, answer: Answer): void;
}
export interface PromiseLines extends BaseLines {
  question(query: string, options?: Question): Promise<string>;
}
export interface Interfaces {
  Interface: new (...args: Args) => Lines;
  PromiseInterface: new (...args: Args) => PromiseLines;
  createInterface(...args: Args): Lines;
  createPromiseInterface(...args: Args): PromiseLines;
}
const implementations = new WeakMap<typeof Events, Interfaces>();
export function interfaces(fallback: typeof Events) {
  const events = builtin('node:events')?.EventEmitter ?? fallback;
  let api = implementations.get(events);
  if (!api) {
    api = createInterfaces(events);
    implementations.set(events, api);
  }
  return api;
}

function createInterfaces(EventEmitter: typeof Events): Interfaces {
  class Base extends EventEmitter {
    readonly input: Input;
    readonly output?: Output;
    readonly terminal: boolean;
    readonly crlfDelay: number;
    readonly tabSize: number;
    readonly history: string[];
    readonly historySize: number;
    readonly escapeCodeTimeout: number;
    readonly completer?: Completer;
    historyIndex = -1;
    line = '';
    cursor = 0;
    paused = false;
    closed = false;
    #prompt: string;
    #displayedRow = 0;
    #partial = '';
    #cr?: number;
    #deduplicate: boolean;
    #source: ReturnType<typeof source>;
    #keys: ReturnType<typeof keyDecoder>;
    #decoder = new TextDecoder('utf-8', { ignoreBOM: true });
    #iterator?: AsyncIterableIterator<string>;
    #signal?: AbortSignal;
    #question?: {
      answer: Answer;
      prompt: string;
      cleanup(): void;
      reject?: (error: Error) => void;
    };

    constructor(
      input: Input | Options,
      output?: Output,
      completer?: Completer,
      terminal?: boolean,
    ) {
      super();
      const options: Options =
        input && typeof input === 'object' && 'input' in input
          ? input
          : { input, output, completer, terminal };
      this.input = options.input;
      this.output = options.output;
      this.terminal = options.terminal ?? !!this.output?.isTTY;
      this.crlfDelay = Math.max(100, options.crlfDelay ?? 100);
      this.#prompt = options.prompt ?? '> ';
      if (options.history !== undefined && !Array.isArray(options.history))
        throw invalid('history must be an array');
      this.history = options.history ?? [];
      this.historySize = range(
        'historySize',
        options.historySize ?? 30,
        0,
        Number.MAX_SAFE_INTEGER,
      );
      this.tabSize = range('tabSize', options.tabSize ?? 8, 1, Number.MAX_SAFE_INTEGER);
      this.escapeCodeTimeout = range(
        'escapeCodeTimeout',
        options.escapeCodeTimeout ?? 500,
        0,
        Number.MAX_SAFE_INTEGER,
      );
      this.#deduplicate = !!options.removeHistoryDuplicates;
      this.completer = options.completer;
      if (this.completer !== undefined && typeof this.completer !== 'function')
        throw invalid('completer must be a function');
      this.#signal = options.signal;
      checkSignal(this.#signal);
      this.#keys = keyDecoder((ch, key) => this.#edit(ch, key), this.escapeCodeTimeout);
      this.#source = source(this.input, {
        data: (chunk) => this.#data(chunk),
        end: () => this.#end(),
        error: (error) => this.emit('error', error),
      });
      if (this.#signal?.aborted) queueMicrotask(this.#abort);
      else {
        this.#signal?.addEventListener('abort', this.#abort, { once: true });
        this.#source.start(this.terminal);
      }
    }

    #abort = () => this.close();

    #data(chunk: string | Uint8Array) {
      if (this.closed) return;
      const text =
        typeof chunk === 'string'
          ? this.#decoder.decode() + chunk
          : this.#decoder.decode(chunk, { stream: true });
      if (!text) return;
      if (this.terminal) this.#keys.push(text);
      else this.#split(text);
    }

    #split(text: string) {
      // Scan only new text. Avoid re-scanning a long partial line on every
      // chunk. A trailing CR completes a line immediately, even before EOF.
      let start =
        this.#cr !== undefined && Date.now() - this.#cr <= this.crlfDelay && text.startsWith('\n')
          ? 1
          : 0;
      this.#cr = text.endsWith('\r') ? Date.now() : undefined;
      const endings = /\r\n|[\r\n\u2028\u2029]/g;
      endings.lastIndex = start;
      for (let match; (match = endings.exec(text));) {
        const value = this.#partial + text.slice(start, match.index);
        this.#partial = '';
        start = endings.lastIndex;
        this.#deliver(value);
        if (this.closed) return;
      }
      this.#partial += text.slice(start);
    }

    #end() {
      if (this.closed) return;
      const tail = this.#decoder.decode();
      if (this.terminal) {
        this.#keys.push(tail);
        this.#keys.flush();
        if (this.line) this.#deliver(this.line);
      } else {
        if (tail) this.#split(tail);
        if (this.#partial) this.#deliver(this.#partial);
      }
      this.close();
    }

    #resetQuestion() {
      const question = this.#question;
      if (question) {
        this.#question = undefined;
        question.cleanup();
        this.#prompt = question.prompt;
      }
      return question;
    }

    #deliver(value: string) {
      const question = this.#resetQuestion();
      if (question) question.answer.call(this, value);
      else this.emit('line', value);
    }

    protected ask(
      query: string,
      options: Question,
      answer: Answer,
      reject?: (error: Error) => void,
    ) {
      if (this.closed) throw closedError();
      const signal = options.signal;
      checkSignal(signal);
      if (signal?.aborted) {
        reject?.(abortError(signal.reason));
        return;
      }
      if (this.#question) {
        this.prompt();
        reject?.(
          Object.assign(new Error('A question is already pending'), { code: 'ERR_INVALID_STATE' }),
        );
        return;
      }
      const abort = () => {
        this.#finishLine();
        this.#resetQuestion();
        this.line = '';
        this.cursor = 0;
        reject?.(abortError(signal?.reason));
      };
      this.#question = {
        answer,
        reject,
        prompt: this.#prompt,
        cleanup: () => signal?.removeEventListener('abort', abort),
      };
      this.setPrompt(query);
      signal?.addEventListener('abort', abort, { once: true });
      this.prompt();
    }

    close() {
      if (this.closed) return;
      this.closed = true;
      this.#signal?.removeEventListener('abort', this.#abort);
      this.#keys.clear();
      this.#source.stop(this.terminal);
      this.#resetQuestion()?.reject?.(closedError());
      if (!this.paused) {
        this.paused = true;
        this.#source.pause();
        this.emit('pause');
      }
      this.emit('close');
    }

    [Symbol.dispose]() {
      this.close();
    }
    [Symbol.asyncIterator]() {
      return (this.#iterator ??= iterator(this));
    }
    pause() {
      if (this.closed) throw closedError();
      if (!this.paused) {
        this.paused = true;
        this.#source.pause();
        this.emit('pause');
      }
      return this;
    }
    resume() {
      if (this.closed) throw closedError();
      if (this.paused) {
        this.paused = false;
        this.#source.resume();
        this.emit('resume');
      }
      return this;
    }
    setPrompt(prompt: string) {
      this.#prompt = prompt;
    }
    getPrompt() {
      return this.#prompt;
    }
    prompt(preserveCursor = false) {
      this.resume();
      if (this.terminal) {
        if (!preserveCursor) this.cursor = 0;
        this.#refresh();
      } else this.output?.write(this.#prompt);
    }
    write(data: string | Uint8Array | null, key?: Key) {
      this.resume();
      if (this.terminal && key) this.#edit(undefined, key);
      else if (data !== null) this.#data(data);
    }

    getCursorPos() {
      return this.#position(this.line.slice(0, this.cursor));
    }

    #position(line: string) {
      const columns = this.output?.columns || Infinity;
      const value = (this.#prompt + line).replace(/\x1b\[[0-9;]*[A-Za-z]/g, '');
      let cols = 0,
        rows = 0;
      for (const char of value) {
        if (char === '\n') {
          rows++;
          cols = 0;
          continue;
        }
        if (char === '\t') cols += this.tabSize - (cols % this.tabSize);
        else if (!/[\p{Mark}\p{Control}]/u.test(char)) {
          const wide =
            /[\p{Ideographic}\p{Extended_Pictographic}\u3040-\u30ff\uac00-\ud7a3\uff01-\uff60]/u.test(
              char,
            );
          if (wide && cols === columns - 1) cols++;
          cols += wide ? 2 : 1;
        }
        rows += Math.floor(cols / columns);
        cols %= columns;
      }
      return { cols, rows };
    }

    #refresh() {
      if (!this.output) return;
      // The physical cursor may be partway up a wrapped line. Clear from
      // its original prompt, including rows no longer needed after an edit.
      const end = this.#position(this.line);
      const cursor = this.cursor === this.line.length ? end : this.getCursorPos();
      if (this.#displayedRow) moveCursor(this.output, 0, -this.#displayedRow);
      cursorTo(this.output, 0);
      clearScreenDown(this.output);
      this.output.write(this.#prompt + this.line);
      // Terminals defer wrapping at the right margin until the next character.
      if (end.cols === 0 && end.rows) this.output.write(' ');
      cursorTo(this.output, cursor.cols);
      if (end.rows !== cursor.rows) moveCursor(this.output, 0, cursor.rows - end.rows);
      this.#displayedRow = cursor.rows;
    }

    #finishLine() {
      if (this.terminal && this.output) {
        const remaining = this.#position(this.line).rows - this.#displayedRow;
        if (remaining > 0) moveCursor(this.output, 0, remaining);
      }
      this.#displayedRow = 0;
      this.output?.write('\r\n');
    }

    #insert(text: string) {
      const end = this.cursor === this.line.length;
      this.line = this.line.slice(0, this.cursor) + text + this.line.slice(this.cursor);
      this.cursor += text.length;
      if (end && (!this.output?.columns || this.getCursorPos().rows === this.#displayedRow))
        this.output?.write(text);
      else this.#refresh();
    }

    #complete() {
      if (!this.completer) return this.#insert('\t');
      const apply = (error: Error | null, result: Completion) => {
        if (this.closed) return;
        if (error) {
          this.emit('error', error);
          return;
        }
        const [matches, fragment] = result;
        if (!matches.length) return;
        let prefix = matches[0];
        for (const word of matches.slice(1)) {
          while (prefix && !word.startsWith(prefix)) prefix = prefix.slice(0, -1);
        }
        if (prefix.length > fragment.length) this.#insert(prefix.slice(fragment.length));
        else if (matches.length > 1) {
          this.#finishLine();
          this.output?.write(matches.join('\t') + '\r\n');
          this.#refresh();
        }
      };
      const result = this.completer(this.line.slice(0, this.cursor), apply);
      if (Array.isArray(result)) apply(null, result);
      else if (result)
        void result.then(
          (value) => apply(null, value),
          (error) => this.emit('error', error),
        );
    }

    #edit(ch: string | undefined, key: Key) {
      if (this.closed) return;
      const now = Date.now();
      const previous = this.#cr;
      this.#cr = key.name === 'return' ? now : undefined;
      if (key.name === 'enter' && previous !== undefined && now - previous <= this.crlfDelay)
        return;
      const before = this.line.slice(0, this.cursor);
      const after = this.line.slice(this.cursor);
      const left = /.$/u.exec(before)?.[0].length ?? 0;
      const right = /^./u.exec(after)?.[0].length ?? 0;
      switch (key.ctrl ? 'ctrl-' + key.name : key.name) {
        case 'return':
        case 'enter': {
          const value = this.line;
          if (this.historySize && value.trim() && this.history[0] !== value) {
            const index = this.history.indexOf(value);
            if (this.#deduplicate && index >= 0) this.history.splice(index, 1);
            this.history.unshift(value);
            if (this.history.length > this.historySize) this.history.length = this.historySize;
            this.emit('history', this.history);
          }
          this.historyIndex = -1;
          this.#finishLine();
          this.line = '';
          this.cursor = 0;
          this.#deliver(value);
          return;
        }
        case 'ctrl-c':
          if (!this.emit('SIGINT')) this.close();
          return;
        case 'ctrl-d':
          if (!this.line) return this.close();
        case 'delete':
          this.line = before + after.slice(right);
          break;
        case 'backspace':
        case 'ctrl-h':
          this.cursor -= left;
          this.line = before.slice(0, this.cursor) + after;
          break;
        case 'ctrl-u':
          this.line = after;
          this.cursor = 0;
          break;
        case 'ctrl-k':
          this.line = before;
          break;
        case 'home':
        case 'ctrl-a':
          this.cursor = 0;
          break;
        case 'end':
        case 'ctrl-e':
          this.cursor = this.line.length;
          break;
        case 'left':
        case 'ctrl-b':
          this.cursor -= left;
          break;
        case 'right':
        case 'ctrl-f':
          this.cursor += right;
          break;
        case 'up':
        case 'down': {
          const index = this.historyIndex + (key.name === 'up' ? 1 : -1);
          if (index < -1 || index >= this.history.length) return;
          this.historyIndex = index;
          this.line = this.history[index] ?? '';
          this.cursor = this.line.length;
          break;
        }
        case 'tab':
          return this.#complete();
        default:
          if (ch && !key.ctrl && !key.meta) this.#insert(ch);
          return;
      }
      this.#refresh();
    }
  }

  class Interface extends Base {
    question(query: string, options: Question | Answer, callback?: Answer) {
      if (typeof options === 'function') this.ask(query, {}, options);
      else if (typeof callback === 'function') this.ask(query, options ?? {}, callback);
    }
  }

  class PromiseInterface extends Base {
    question(query: string, options: Question = {}) {
      return new Promise<string>((resolve, reject) => this.ask(query, options, resolve, reject));
    }
  }

  function withPromisify() {
    Object.defineProperty(
      Interface.prototype.question,
      Symbol.for('nodejs.util.promisify.custom'),
      {
        value: PromiseInterface.prototype.question,
      },
    );
    // The callback constructor also accepts a call without new.
    return new Proxy(Interface, {
      apply: (target, _receiver, args) => Reflect.construct(target, args),
    });
  }
  const CallbackInterface: typeof Interface = /* @__PURE__ */ withPromisify();

  function createInterface(...args: ConstructorParameters<typeof Interface>) {
    return new CallbackInterface(...args);
  }

  function createPromiseInterface(...args: ConstructorParameters<typeof PromiseInterface>) {
    return new PromiseInterface(...args);
  }

  return {
    Interface: CallbackInterface,
    PromiseInterface,
    createInterface,
    createPromiseInterface,
  };
}
