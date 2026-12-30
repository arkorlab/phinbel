import assert from 'node:assert/strict';
import { once } from 'node:events';
import { PassThrough, Readable } from 'node:stream';
import test from 'node:test';
import { promisify } from 'node:util';

import rp from '../dist/adapters/node/native-readline-promises.js';
import rl, { createInterface, promises } from '../dist/adapters/node/native-readline.js';
import plain from '../dist/adapters/node/readline.js';

for (const api of [rl, plain]) {
  const target = api === rl ? 'native' : 'portable';

  test(
    target + ' readline decodes fragmented UTF-8, CRLF, Unicode separators and unterminated EOF',
    async () => {
      const data = Buffer.from('\ufeffone\r\n二🌐\n\nc\rd\u2028e\u2029f');
      const input = Readable.from([...data].map((value) => Uint8Array.of(value)));
      const lines = api.createInterface({ input, crlfDelay: Infinity });
      assert.ok(lines instanceof api.Interface);
      const events = [];
      lines.on('line', (value) => events.push(value));
      assert.deepEqual(await Array.fromAsync(lines), ['\ufeffone', '二🌐', '', 'c', 'd', 'e', 'f']);
      assert.deepEqual(events, ['\ufeffone', '二🌐', '', 'c', 'd', 'e', 'f']);
      assert.ok(lines.closed);
      assert.equal(input.listenerCount('data'), 0);
      assert.equal(input.listenerCount('end'), 0);
      assert.equal(input.listenerCount('error'), 0);
      for (const [chunks, expected] of [
        [[], []],
        [['a\r', '\n'], ['a']],
        [
          ['\r', '\r'],
          ['', ''],
        ],
        [
          ['x\n', Uint8Array.of(240, 159)],
          ['x', '�'],
        ],
      ]) {
        assert.deepEqual(
          await Array.fromAsync(api.createInterface({ input: Readable.from(chunks) })),
          expected,
        );
      }
    },
  );

  test(
    target + ' readline handles callback and promise questions, prompts and signal cleanup',
    async () => {
      const input = new PassThrough();
      const output = new PassThrough();
      const callback = api.Interface(input, output);
      assert.ok(callback instanceof api.Interface);
      callback.setPrompt('next> ');
      const events = [];
      callback.on('pause', () => events.push('pause'));
      callback.on('resume', () => events.push('resume'));
      callback.on('line', (line) => events.push(line));
      callback.pause();
      callback.question('ask> ', (answer) => events.push('answer ' + answer));
      assert.equal(callback.getPrompt(), 'ask> ');
      input.write('first\nsecond\n');
      assert.equal(callback.getPrompt(), 'next> ');
      callback.prompt();
      const ac = new AbortController();
      callback.question('ignore> ', { signal: ac.signal }, () => assert.fail('called after abort'));
      ac.abort();
      callback.write('third\n');
      assert.deepEqual(events, ['pause', 'resume', 'answer first', 'second', 'third']);
      assert.equal(output.read(output.readableLength).toString(), 'ask> next> ignore> \r\n');
      const q = promisify(callback.question).call(callback, 'query> ');
      input.write('promisified\n');
      assert.equal(await q, 'promisified');
      callback.close();
      callback.close();
      assert.throws(() => callback.question('closed', () => {}), { code: 'ERR_USE_AFTER_CLOSE' });

      const lines = api.promises.createInterface({ input, output });
      assert.ok(lines instanceof api.promises.Interface);
      const ask = new AbortController();
      const aborted = lines.question('cancel?', { signal: ask.signal });
      ask.abort('cancelled');
      await assert.rejects(aborted, { name: 'AbortError', cause: 'cancelled', code: 'ABORT_ERR' });
      await assert.rejects(lines.question('skip', { signal: ask.signal }), { code: 'ABORT_ERR' });
      const answer = lines.question('valid?');
      input.write('yes\r\n');
      assert.equal(await answer, 'yes');
      lines[Symbol.dispose]();
      await assert.rejects(lines.question('closed?'), { code: 'ERR_USE_AFTER_CLOSE' });
    },
  );

  test(
    target + ' readline releases Web readers on close, abort and early iteration exit',
    async () => {
      let cancelled = 0;
      const stream = new ReadableStream({
        start(c) {
          c.enqueue(new TextEncoder().encode('first\nsecond\n'));
        },
        cancel() {
          cancelled++;
        },
      });
      const lines = api.createInterface({ input: stream });
      for await (const line of lines) {
        assert.equal(line, 'first');
        break;
      }
      assert.equal(cancelled, 1);
      assert.ok(lines.closed);
      assert.equal(stream.locked, false);

      const ac = new AbortController();
      const input = new ReadableStream({
        cancel() {
          cancelled++;
        },
      });
      const pending = api.createInterface({ input, signal: ac.signal });
      const read = pending[Symbol.asyncIterator]().next();
      ac.abort();
      assert.deepEqual(await read, { done: true, value: undefined });
      assert.equal(input.locked, false);
      assert.equal(cancelled, 2);
      const broken = new ReadableStream({
        start(c) {
          c.error(new Error('input'));
        },
      });
      await assert.rejects(Array.fromAsync(api.createInterface({ input: broken })), /input/);
      assert.equal(broken.locked, false);
    },
  );
}

test('CRLF delay, backpressure and early close on Node streams', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 0 });
  const input = new PassThrough();
  const lines = createInterface({ input, crlfDelay: 1 });
  assert.equal(lines.crlfDelay, 100);
  const it = lines[Symbol.asyncIterator]();
  input.write('immediate\r');
  t.mock.timers.tick(50);
  input.write('\nlate\r');
  t.mock.timers.tick(101);
  input.write('\n');
  assert.equal((await it.next()).value, 'immediate');
  assert.equal((await it.next()).value, 'late');
  assert.equal((await it.next()).value, '');
  input.write('x\n'.repeat(1500));
  assert.equal(input.isPaused(), true);
  for (let i = 0; i < 1000; i++) assert.equal((await it.next()).value, 'x');
  assert.equal(input.isPaused(), false);
  await it.return();
  assert.ok(lines.closed);
  assert.equal(input.listenerCount('data'), 0);
});

test('the callback and promises cursor APIs write ANSI commands and honor commit and rollback', async () => {
  assert.equal(rl.promises, promises);
  assert.equal(promises, rp);
  const output = new PassThrough();
  assert.equal(rl.clearLine(output, -1), true);
  rl.clearLine(output, 0);
  rl.clearLine(output, 1);
  rl.clearScreenDown(output);
  rl.moveCursor(output, -2, 1);
  rl.cursorTo(output, 2, 3);
  await new Promise((resolve) => rl.cursorTo(output, 4, resolve));
  assert.equal(
    output.read(output.readableLength).toString(),
    '\x1b[1K\x1b[2K\x1b[0K\x1b[0J\x1b[2D\x1b[1B\x1b[4;3H\x1b[5G',
  );
  const commands = new rp.Readline(output);
  commands
    .moveCursor(-1, 2)
    .rollback()
    .clearLine(1)
    .clearScreenDown()
    .cursorTo(3)
    .moveCursor(1, -3);
  assert.equal(output.read(), null);
  await commands.commit();
  assert.equal(
    output.read(output.readableLength).toString(),
    '\x1b[0K\x1b[0J\x1b[4G\x1b[1C\x1b[3A',
  );
  assert.throws(() => commands.clearLine(2), { code: 'ERR_OUT_OF_RANGE' });
  new rp.Readline(output, { autoCommit: true }).cursorTo(1);
  await Promise.resolve();
  assert.equal(output.read(output.readableLength).toString(), '\x1b[2G');
});

test('readline keypresses and terminal editing handle split control sequences and history', async () => {
  const input = new PassThrough();
  const keys = [];
  rl.emitKeypressEvents(input);
  rl.emitKeypressEvents(input);
  input.on('keypress', (ch, key) => keys.push([ch, key.name, key.ctrl, key.shift]));
  input.write('A\x1b[');
  input.write('D\x03');
  assert.deepEqual(keys, [
    ['A', 'a', false, true],
    [undefined, 'left', false, false],
    ['\x03', 'c', true, false],
  ]);
  input.end();

  const stream = new PassThrough();
  const raw = [];
  stream.setRawMode = (value) => raw.push(value);
  const lines = createInterface({
    input: stream,
    terminal: true,
    historySize: 2,
    removeHistoryDuplicates: true,
    completer: (s) => [['hello'], s],
  });
  const answers = [];
  lines.on('line', (line) => answers.push(line));
  stream.write('hel\t\r\n');
  stream.write('a🌎');
  assert.deepEqual(lines.getCursorPos(), { cols: 5, rows: 0 });
  lines.write(null, { name: 'left' });
  lines.write('b');
  lines.write(null, { name: 'return' });
  stream.write('hello\r');
  assert.deepEqual(answers, ['hello', 'ab🌎', 'hello']);
  assert.deepEqual(lines.history, ['hello', 'ab🌎']);
  const interrupt = once(lines, 'SIGINT');
  stream.write('\x03');
  await interrupt;
  assert.equal(lines.closed, false);
  lines.close();
  assert.deepEqual(raw, [true, false]);
});

test('wrapped prompts redraw from their first row and restore the edited cursor row', () => {
  const input = new PassThrough();
  const output = new PassThrough();
  output.columns = 5;
  const take = () => output.read(output.readableLength)?.toString();
  const lines = createInterface({ input, output, terminal: true, prompt: '> ' });
  const key = (name) => lines.write(null, { name });
  lines.prompt();
  lines.write('abcdef');
  assert.deepEqual(lines.getCursorPos(), { rows: 1, cols: 3 });
  take();
  key('home');
  assert.equal(take(), '\x1b[1A\x1b[1G\x1b[0J> abcdef\x1b[3G\x1b[1A');
  assert.deepEqual(lines.getCursorPos(), { rows: 0, cols: 2 });
  lines.write('z');
  assert.equal(take(), '\x1b[1G\x1b[0J> zabcdef\x1b[4G\x1b[1A');
  key('return');
  assert.equal(take(), '\x1b[1B\r\n');
  lines.prompt();
  take();
  key('up');
  assert.equal(take(), '\x1b[1G\x1b[0J> zabcdef\x1b[5G');
  lines.write(null, { ctrl: true, name: 'u' });
  assert.equal(take(), '\x1b[1A\x1b[1G\x1b[0J> \x1b[3G');
  lines.write('abc');
  assert.match(take(), /> abc \x1b\[1G$/);
  assert.deepEqual(lines.getCursorPos(), { rows: 1, cols: 0 });
  lines.close();
});

test('closing an iterable always finishes even if return throws or rejects', async () => {
  for (const sync of [true, false]) {
    let count = 0;
    const input = {
      [Symbol.iterator]() {
        return this;
      },
      next() {
        return { value: 'ok\n', done: false };
      },
      return() {
        count++;
        const error = new Error('cleanup');
        if (sync) throw error;
        return Promise.reject(error);
      },
    };
    const lines = createInterface({ input });
    const events = [];
    lines.on('pause', () => events.push('pause'));
    lines.on('close', () => events.push('close'));
    for await (const line of lines) {
      assert.equal(line, 'ok');
      break;
    }
    lines.close();
    assert.equal(count, 1);
    assert.deepEqual(events, ['pause', 'close']);
  }
});

test('a failure on the first synchronous read reaches the async iterator once', async () => {
  for (const reason of [new Error('first read'), null]) {
    function* input() {
      throw reason;
    }
    const lines = createInterface({ input: input() });
    const iter = lines[Symbol.asyncIterator]();
    // Give the input time to fail before the first next() call.
    await new Promise(setImmediate);
    await assert.rejects(iter.next(), (error) => error === reason);
    assert.deepEqual(await iter.next(), { value: undefined, done: true });
    assert.ok(lines.closed);
  }
});
