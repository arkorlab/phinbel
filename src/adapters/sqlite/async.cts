import events = require('node:events');

import SQLite = require('./better.cjs');
import parameters = require('./parameters.cjs');

type Callback = (this: any, err: unknown, ...values: any[]) => void;
type Connection = ReturnType<typeof SQLite>;
type Query = ReturnType<Connection['prepare']>;
const OPEN_READONLY = 1,
  OPEN_READWRITE = 2,
  OPEN_CREATE = 4,
  OPEN_FULLMUTEX = 65536;

function takeCallback(values: unknown[]) {
  if (typeof values.at(-1) === 'function') return values.pop() as Callback;
}

function report(target: events.EventEmitter, cb: Callback | undefined, error: unknown) {
  if (cb) cb.call(target, error);
  else target.emit('error', error);
}

function unsupported(feature: string): never {
  throw new Error(feature + ' is not available on the Worker SQLite driver');
}

// Keep the upstream sqlite3 JS wrappers. The native binding they expect
// serializes callbacks, including errors opening or preparing a statement.
// Each connection owns its database. Never cache /tmp handles in the isolate.
class Database extends events.EventEmitter {
  #db?: Connection;
  readonly mode: number;
  #trace = false;

  constructor(
    readonly filename: string,
    mode?: number | Callback,
    callback?: Callback,
  ) {
    super();
    const cb = typeof mode === 'function' ? mode : callback;
    this.mode = typeof mode === 'number' ? mode : OPEN_READWRITE | OPEN_CREATE | OPEN_FULLMUTEX;
    queueMicrotask(() => {
      try {
        this.#db = SQLite(filename, {
          readonly: !!(this.mode & OPEN_READONLY),
          fileMustExist: !(this.mode & OPEN_CREATE),
          verbose: (sql: string) => {
            if (this.#trace) this.emit('trace', sql);
          },
        });
      } catch (error) {
        return report(this, cb, error);
      }
      cb?.call(this, null);
      this.emit('open');
    });
  }

  get open() {
    return !!this.#db?.open;
  }
  connection(): Connection {
    if (!this.#db?.open) throw new SQLite.SqliteError('Database is not open', 'SQLITE_MISUSE');
    return this.#db;
  }

  exec(sql: string, cb?: Callback) {
    queueMicrotask(() => {
      try {
        this.connection().exec(sql);
      } catch (error) {
        return report(this, cb, error);
      }
      cb?.call(this, null);
    });
    return this;
  }
  serialize(cb?: () => void) {
    cb?.call(this);
    return this;
  }
  parallelize(cb?: () => void) {
    return this.serialize(cb);
  }
  wait(cb?: Callback) {
    queueMicrotask(() => cb?.call(this, null));
    return this;
  }
  close(cb?: Callback) {
    queueMicrotask(() => {
      try {
        this.connection().close();
      } catch (error) {
        return report(this, cb, error);
      }
      cb?.call(this, null);
      this.emit('close');
    });
    return this;
  }
  configure(name: string, value: unknown) {
    if (name === 'trace') this.#trace = !!value;
    else if (name === 'busyTimeout' && Number.isSafeInteger(value))
      this.exec('PRAGMA busy_timeout=' + String(value));
    else unsupported('SQLite option ' + name);
    return this;
  }
  loadExtension(_file: string, cb?: Callback) {
    queueMicrotask(() =>
      report(this, cb, new Error('Workers cannot load native SQLite extensions')),
    );
    return this;
  }
  interrupt() {
    unsupported('Interrupting a synchronous query');
  }
}

function cell(v: unknown) {
  if (v == null) return null;
  if (typeof v === 'boolean') return BigInt(Number(v));
  if (typeof v === 'number' && Number.isInteger(v) && v === (v | 0)) return BigInt(v);
  if (v instanceof Date) return Number(v);
  if (v instanceof Uint8Array) return new Uint8Array(v);
  return v;
}

// node-sqlite3 accepts positional arrays, one-based keys, and named
// placeholders including their sigil. Unbound slots default to SQL NULL.
function inputs(source: string, args: unknown[]) {
  const slots = parameters.slots(source);
  const first = args[0];
  const list = Array.isArray(first) ? first : args;
  const object =
    first &&
    typeof first === 'object' &&
    !(first instanceof Uint8Array) &&
    !(first instanceof Date) &&
    !Array.isArray(first)
      ? (first as Record<string, unknown>)
      : undefined;
  const positional: unknown[] = [];
  const named: Record<string, unknown> = Object.create(null);
  if (!object && list.length > slots.length)
    throw new SQLite.SqliteError('column index out of range', 'SQLITE_RANGE');
  const values = new Map(
    Object.entries(object ?? {}).map(([key, v]) => [key.replace(/^[:@$?]/, ''), v]),
  );
  for (const [i, key] of slots.entries()) {
    const v = object
      ? values.has(key ?? '')
        ? values.get(key!)
        : values.get(String(i + 1))
      : list[i];
    if (key === undefined) positional.push(cell(v));
    else named[key] = cell(v);
  }
  return [...positional, named];
}

class Statement extends events.EventEmitter {
  #stmt?: Query;
  #failed = false;
  #finalized = false;
  #bound: unknown[] = [];
  #rows?: Iterator<unknown>;
  lastID?: number;
  changes?: number;
  constructor(
    readonly db: Database,
    readonly sql: string,
    cb?: Callback,
  ) {
    super();
    queueMicrotask(() => {
      try {
        this.#stmt = db.connection().prepare(sql);
      } catch (error) {
        this.#failed = true;
        return report(this, cb, error);
      }
      cb?.call(this, null);
    });
  }

  private resetCursor() {
    this.#rows?.return?.();
    this.#rows = undefined;
  }
  private schedule(cb: Callback | undefined, fn: (query: Query) => unknown[]) {
    queueMicrotask(() => {
      if (this.#failed) return; // The prepare callback has already received the error.
      let result;
      try {
        if (this.#finalized || !this.#stmt)
          throw new SQLite.SqliteError('Statement is finalized', 'SQLITE_MISUSE');
        result = fn(this.#stmt);
      } catch (error) {
        return report(this, cb, error);
      }
      cb?.call(this, null, ...result);
    });
    return this;
  }
  private values(args: unknown[]) {
    if (args.length) this.#bound = inputs(this.sql, args);
    return this.#bound.length ? this.#bound : inputs(this.sql, []);
  }
  bind(...args: unknown[]) {
    return this.schedule(takeCallback(args), () => {
      this.resetCursor();
      this.#bound = inputs(this.sql, args);
      return [];
    });
  }
  reset(cb?: Callback) {
    return this.schedule(cb, () => {
      this.resetCursor();
      return [];
    });
  }
  finalize(cb?: Callback) {
    return this.schedule(cb, () => {
      this.resetCursor();
      this.#finalized = true;
      this.#stmt = undefined;
      return [];
    });
  }
  run(...args: unknown[]) {
    return this.schedule(takeCallback(args), (stmt) => {
      this.resetCursor();
      const result = stmt.run(...this.values(args));
      this.lastID = Number(result.lastInsertRowid);
      this.changes = result.changes;
      return [];
    });
  }
  get(...args: unknown[]) {
    return this.schedule(takeCallback(args), (stmt) => {
      if (args.length) this.resetCursor();
      this.#rows ??= stmt.iterate(...this.values(args));
      return [this.#rows.next().value];
    });
  }
  all(...args: unknown[]) {
    return this.schedule(takeCallback(args), (stmt) => {
      this.resetCursor();
      return [stmt.all(...this.values(args))];
    });
  }
  each(...args: unknown[]) {
    const last = takeCallback(args);
    const row = takeCallback(args);
    const visit = row ?? last;
    return this.schedule(row ? last : undefined, (stmt) => {
      this.resetCursor();
      let count = 0;
      for (const value of stmt.iterate(...this.values(args))) {
        visit?.call(this, null, value);
        count++;
      }
      return [count];
    });
  }
}

class Backup {
  constructor() {
    unsupported('Native database backup');
  }
}

export = {
  Database,
  Statement,
  Backup,
  OPEN_READONLY,
  OPEN_READWRITE,
  OPEN_CREATE,
  OPEN_FULLMUTEX,
  OPEN_NOMUTEX: 32768,
  OPEN_URI: 64,
  OPEN_SHAREDCACHE: 131072,
  OPEN_PRIVATECACHE: 262144,
  OK: 0,
  ERROR: 1,
  BUSY: 5,
  LOCKED: 6,
  READONLY: 8,
  INTERRUPT: 9,
  CANTOPEN: 14,
  CONSTRAINT: 19,
  MISUSE: 21,
  RANGE: 25,
};
