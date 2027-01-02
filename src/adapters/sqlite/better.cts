import params = require('./parameters.cjs');
import Bytes = require('../buffer.cjs');
import sql = require('./sql.cjs');

type Connection = ReturnType<typeof sql.memory>;
type Query = ReturnType<Connection['prepare']>;
type Cell = ReturnType<Query['get']>[number];

class SqliteError extends Error {
  readonly name = 'SqliteError';
  constructor(
    message: string,
    readonly code = 'SQLITE_ERROR',
  ) {
    super(message);
  }
}

function execute<T>(operation: () => T): T {
  try {
    return operation();
  } catch (e) {
    if (
      !(e instanceof Error) ||
      e instanceof TypeError ||
      e instanceof RangeError ||
      e instanceof SqliteError
    )
      throw e;
    const constraint = /^(UNIQUE|NOT NULL|CHECK|FOREIGN KEY) constraint failed/.exec(e.message);
    const code = constraint
      ? 'SQLITE_CONSTRAINT_' + constraint[1].replaceAll(' ', '')
      : /readonly/.test(e.message)
        ? 'SQLITE_READONLY'
        : 'SQLITE_ERROR';
    throw new SqliteError(e.message, code);
  }
}

function value(input: Cell) {
  return input instanceof Uint8Array ? Bytes.from(input) : input;
}

class Statement {
  readonly reader: boolean;
  readonly database: MemoryDatabase;
  readonly source: string;
  #safe: boolean;
  #mode: 'raw' | 'pluck' | 'object' = 'object';
  #bound?: Cell[];
  readonly #parameters: ReturnType<typeof params.slots>;
  readonly #names: string[];
  #busy = false;
  constructor(database: MemoryDatabase, source: string, safe: boolean) {
    this.database = database;
    this.source = source;
    this.#safe = safe;
    const q = this.#prepare();
    try {
      const tail = source.slice(q.getSQL().length);
      if (tail.replace(/--[^\n]*|\/\*[\s\S]*?\*\//g, '').trim())
        throw new RangeError('The supplied SQL string contains more than one statement');
      this.#names = q.getColumnNames();
      this.reader = this.#names.length > 0;
      this.#parameters = params.slots(q.getSQL());
    } finally {
      q.free();
    }
  }
  #prepare() {
    const db = this.database.connection();
    return execute(() => db.prepare(this.source));
  }
  get busy() {
    return this.#busy;
  }
  columns() {
    this.database.connection();
    if (!this.reader) throw new TypeError('This statement does not return data');
    // sql.js provides column names but no sqlite3_column_origin_name metadata.
    return this.#names.map((name) => ({
      name,
      column: null,
      table: null,
      database: null,
      type: null,
    }));
  }
  raw(enabled = true) {
    if (!this.reader) throw new TypeError('This statement does not return data');
    this.#mode = enabled ? 'raw' : 'object';
    return this;
  }
  pluck(enabled = true) {
    if (!this.reader) throw new TypeError('This statement does not return data');
    this.#mode = enabled ? 'pluck' : 'object';
    return this;
  }
  safeIntegers(enabled = true) {
    this.#safe = enabled;
    return this;
  }
  bind(...args: unknown[]) {
    if (this.#bound)
      throw new TypeError('The bind() method can only be invoked once per statement');
    this.#bound = params.bind(this.#parameters, args);
    return this;
  }
  *#rows(args: unknown[], discard = false) {
    if (this.#busy) throw new TypeError('This statement is busy executing a query');
    if (this.#bound && args.length)
      throw new TypeError('This statement already has bound parameters');
    if (!discard && !this.reader)
      throw new TypeError('This statement does not return data. Use run() instead');
    const values = this.#bound ?? params.bind(this.#parameters, args);
    const query = this.#prepare();
    let stepped = false;
    this.#busy = true;
    try {
      this.database.log?.(this.source);
      query.phinbelDoubles = true;
      execute(() => query.bind(values));
      const names = query.getColumnNames();
      for (;;) {
        stepped = false;
        const more = execute(() => this.database.step(query));
        stepped = true;
        if (!more) break;
        if (discard) continue;
        const row = query.get(undefined, { useBigInt: this.#safe }).map(value);
        if (this.#mode === 'raw') yield row;
        else if (this.#mode === 'pluck') yield row[0];
        else yield Object.fromEntries(names.map((name, i) => [name, row[i]]));
      }
    } finally {
      query.free();
      this.#busy = false;
      // get() and a break from iterate() close the generator at yield.
      // SQLite has already applied every change in a RETURNING statement.
      if (stepped) this.database.finished(this.source);
    }
  }
  iterate(...args: unknown[]) {
    return this.#rows(args);
  }
  all(...args: unknown[]) {
    return [...this.#rows(args)];
  }
  get(...args: unknown[]) {
    for (const row of this.#rows(args)) return row;
  }
  run(...args: unknown[]) {
    const db = this.database.connection();
    const total = () => db.exec('SELECT total_changes()')[0].values[0][0];
    const before = total();
    this.#rows(args, true).next();
    const changes = total() === before ? 0 : db.getRowsModified();
    const last = db.prepare('SELECT last_insert_rowid()');
    try {
      last.step();
      return { changes, lastInsertRowid: last.get(undefined, { useBigInt: this.#safe })[0] };
    } finally {
      last.free();
    }
  }
}

interface Options {
  readonly?: boolean;
  fileMustExist?: boolean;
  verbose?: (sql: string) => void;
  nativeBinding?: unknown;
  timeout?: number;
}

class MemoryDatabase {
  readonly name: string;
  readonly memory: boolean;
  readonly readonly: boolean;
  readonly log?: Options['verbose'];
  #db?: Connection;
  #safe = false;
  #depth = 0;
  #transaction = false;
  #write?: (data: Uint8Array) => void;
  constructor(filename: unknown = '', options: Options = {}) {
    let bytes = filename instanceof Uint8Array ? filename : undefined;
    this.memory = !!bytes || filename === '' || filename === ':memory:' || filename == null;
    this.name = this.memory
      ? bytes || filename === ':memory:'
        ? ':memory:'
        : ''
      : String(filename);
    if (options.nativeBinding != null)
      throw new TypeError('Workers cannot load native SQLite bindings');
    if (options.readonly && this.memory && !bytes)
      throw new TypeError('An in-memory database cannot be readonly');
    this.readonly = !!options.readonly;
    if (!this.memory) {
      const path = globalThis.process?.getBuiltinModule?.('node:path');
      const file = typeof filename === 'string' && path?.posix.normalize(filename);
      if (!file || !file.startsWith('/tmp/'))
        throw new TypeError(
          'Workers support only :memory:, serialized databases or temporary SQLite files under /tmp/',
        );
      const fs = globalThis.process?.getBuiltinModule?.('node:fs');
      if (!fs) throw new TypeError('Temporary SQLite files need nodejs_compat');
      const exists = fs.existsSync(file);
      if (!exists && (this.readonly || options.fileMustExist))
        throw new SqliteError('unable to open database file', 'SQLITE_CANTOPEN');
      if (exists) bytes = fs.readFileSync(file);
      if (!this.readonly) {
        // Workers' /tmp storage is scoped to one request. A snapshot is
        // published only after a write completes outside a transaction.
        this.#write = (data) => fs.writeFileSync(file, data);
      }
    }
    this.log = options.verbose;
    this.#db = execute(() => sql.memory(bytes));
    this.#db.run('PRAGMA foreign_keys=ON');
    if (this.readonly) this.#db.run('PRAGMA query_only=ON');
    if (!bytes) this.#write?.(this.#db.export());
  }
  get open() {
    return !!this.#db;
  }
  get inTransaction() {
    return this.#transaction && this.open;
  }
  #checkTransaction() {
    // sql.js doesn't expose sqlite3_get_autocommit. A deferred BEGIN can
    // only succeed after the last transaction or savepoint has ended. If
    // one is still active, SQLite stops at BEGIN and never runs ROLLBACK.
    try {
      this.connection().run('BEGIN; ROLLBACK');
      this.#transaction = false;
    } catch {
      // Leave the active transaction to its owner.
    }
  }
  step(query: Query) {
    try {
      return query.step();
    } catch (error) {
      // A conflict handler (including one in a trigger) can roll back the
      // whole transaction even when no ROLLBACK statement was issued.
      if (this.inTransaction) this.#checkTransaction();
      else if (this.#write && this.connection().getRowsModified() > 0) {
        // SQLite's FAIL strategy preserves rows changed before a constraint
        // failed, even though the step itself reported an error.
        this.#write(this.connection().export());
      }
      throw error;
    }
  }
  finished(source: string) {
    // Observe transaction boundaries in the actual statements accepted by
    // SQLite, including explicit BEGIN/COMMIT issued by client libraries.
    const sql = source.replace(/^(?:\s|;|--[^\n]*|\/\*[\s\S]*?\*\/)+/, '').trim();
    const command = /^([a-z]+)/i.exec(sql)?.[1].toUpperCase();
    if (command === 'BEGIN' || command === 'SAVEPOINT') this.#transaction = true;
    else if (command === 'COMMIT' || command === 'END') this.#transaction = false;
    // RELEASE can close the outer transaction, and ROLLBACK TO keeps it
    // open. Ask SQLite instead of parsing quoted names and SQL comments.
    else if (command === 'ROLLBACK' || command === 'RELEASE') this.#checkTransaction();
    if (!this.inTransaction && command !== 'SELECT' && command !== 'EXPLAIN')
      this.#write?.(this.connection().export());
  }
  connection(): Connection {
    if (!this.#db) throw new TypeError('The database connection is not open');
    return this.#db;
  }
  exec(text: string) {
    const db = this.connection();
    this.log?.(text);
    if (typeof text !== 'string') throw new TypeError('Expected a SQL string');
    execute(() => {
      for (const q of db.iterateStatements(text)) {
        while (this.step(q)) {
          /* exec discards rows */
        }
        this.finished(q.getSQL());
      }
    });
    return this;
  }
  prepare(text: string) {
    if (typeof text !== 'string') throw new TypeError('Expected first argument to be a string');
    return new Statement(this, text, this.#safe);
  }
  pragma(text: string, options: { simple?: boolean } = {}) {
    const stmt = this.prepare('PRAGMA ' + text);
    if (!stmt.reader) {
      stmt.run();
      return [];
    }
    return options.simple ? stmt.pluck().get() : stmt.all();
  }
  defaultSafeIntegers(enabled = true) {
    this.#safe = enabled;
    return this;
  }
  transaction<T extends unknown[], R>(fn: (...args: T) => R) {
    if (typeof fn !== 'function') throw new TypeError('Expected a transaction callback');
    const db: MemoryDatabase = this;
    function wrap(mode: string) {
      return function (this: unknown, ...args: T) {
        const point = 'phinbel_' + db.#depth;
        const nested = db.inTransaction;
        db.exec(nested ? 'SAVEPOINT ' + point : 'BEGIN ' + mode);
        db.#depth++;
        try {
          const result = fn.apply(this, args);
          if (result && typeof (result as { then?: unknown }).then === 'function')
            throw new TypeError('Transaction functions cannot return a promise');
          db.exec(nested ? 'RELEASE ' + point : 'COMMIT');
          return result;
        } catch (error) {
          if (db.open) {
            try {
              db.exec(nested ? 'ROLLBACK TO ' + point + '; RELEASE ' + point : 'ROLLBACK');
            } catch {
              /* A constraint can already have rolled the transaction back. */
            }
          }
          throw error;
        } finally {
          db.#depth--;
        }
      };
    }
    const variants = {
      default: wrap(''),
      deferred: wrap('DEFERRED'),
      immediate: wrap('IMMEDIATE'),
      exclusive: wrap('EXCLUSIVE'),
      database: db,
    };
    for (const fn of [variants.default, variants.deferred, variants.immediate, variants.exclusive])
      Object.assign(fn, variants);
    return Object.assign(variants.default, variants);
  }
  function(name: string, fn: (...args: Cell[]) => Cell) {
    this.connection().create_function(name, fn);
    return this;
  }
  serialize() {
    if (this.inTransaction) throw new TypeError('Cannot serialize an active transaction');
    const db = this.connection();
    const data = Bytes.from(db.export());
    return data;
  }
  close() {
    this.#db?.close();
    this.#db = undefined;
    return this;
  }
  [Symbol.dispose]() {
    this.close();
  }
}

function Database(filename?: unknown, options?: Options) {
  return new MemoryDatabase(filename, options);
}
Database.prototype = MemoryDatabase.prototype;
export = Object.assign(Database, { SqliteError });
