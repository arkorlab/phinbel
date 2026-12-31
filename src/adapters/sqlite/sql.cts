// The published sql.js API is asynchronous. The pinned asm.js engine also
// populates its module object before returning (see build-portable.mjs).
type Cell = string | number | bigint | Uint8Array | null;

interface Query {
  phinbelDoubles?: boolean;
  bind(params: Cell[] | Record<string, Cell>): boolean;
  getSQL(): string;
  getColumnNames(): string[];
  get(params?: undefined, options?: { useBigInt: boolean }): Cell[];
  step(): boolean;
  free(): void;
}

interface Connection {
  exec(sql: string): Array<{ columns: string[]; values: Cell[][] }>;
  run(sql: string): void;
  prepare(sql: string): Query;
  iterateStatements(sql: string): Iterable<Query>;
  export(): Uint8Array;
  close(): void;
  getRowsModified(): number;
  create_function(name: string, fn: (...args: Cell[]) => Cell): void;
}
interface Engine {
  Database: new (bytes?: Uint8Array) => Connection;
}
type Config = Record<string, unknown> & Partial<Engine>;

const initialize: (config: Config) => Promise<Engine> = require('../portable/sql-asm.cjs');
let loaded: Config | undefined;
let promise: Promise<Engine> | undefined;

function initSqlJs(config: Config = {}) {
  if (!promise) {
    loaded = config;
    promise = initialize(config);
  }
  return promise;
}

function memory(bytes?: Uint8Array) {
  if (!loaded) initSqlJs();
  if (!loaded?.Database) throw new Error('SQLite could not start synchronously.');
  return new loaded.Database(bytes);
}

export = Object.assign(initSqlJs, { default: initSqlJs, memory });
