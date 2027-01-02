import * as duck from '@duckdb/duckdb-wasm/dist/duckdb-node-blocking.cjs';

type Database = Awaited<ReturnType<typeof duck.createDuckDB>>;
type Native = ReturnType<Database['connect']>;
type Table = ReturnType<Native['query']>;
type Options = Map<string, string>;
type Instance = { db?: Database; connections: Set<Connection> };
type Connection = { owner: Instance; native: Native; closed: boolean };
type Enums = Record<string, Record<string, number>>;
type Result = {
  table?: Table;
  names: string[];
  types: number[];
  offset: number;
  statement: number;
  kind: number;
  changes: number;
};
type Chunk = { table: Table; offset: number; rows: number; types: number[] };

const types: Record<string, string> = {
  Bool: 'BOOLEAN',
  Int8: 'TINYINT',
  Int16: 'SMALLINT',
  Int32: 'INTEGER',
  Int64: 'BIGINT',
  Uint8: 'UTINYINT',
  Uint16: 'USMALLINT',
  Uint32: 'UINTEGER',
  Uint64: 'UBIGINT',
  Float32: 'FLOAT',
  Float64: 'DOUBLE',
  Utf8: 'VARCHAR',
  Null: 'SQLNULL',
};

function active(connection: Connection) {
  if (connection.closed || !connection.owner.db) throw new Error('Connection disconnected');
  return connection.native;
}

function disconnect_sync(connection: Connection) {
  if (!connection.closed) {
    connection.native.close();
    connection.owner.connections.delete(connection);
    connection.closed = true;
  }
}

function close_sync(instance: Instance) {
  if (!instance.db) return;
  for (const connection of instance.connections) disconnect_sync(connection);
  instance.db.reset();
  instance.db = undefined;
}

function set_config(config: Options, key: string, value: string) {
  if (key !== 'duckdb_api' && !(key === 'threads' && value === '1'))
    throw new Error('Unsupported DuckDB Wasm setting: ' + key);
  config.set(key, value);
}

async function open(path?: string, config: Options = new Map()): Promise<Instance> {
  if (path && path !== ':memory:') throw new Error('Only in-memory DuckDB instances are supported');
  const bundle = { mainModule: 'duckdb-eh.wasm', mainWorker: '' };
  const db = await duck.createDuckDB(
    { mvp: bundle, eh: bundle },
    new duck.VoidLogger(),
    duck.NODE_RUNTIME,
  );
  await db.instantiate();
  db.open({ maximumThreads: 1, customUserAgent: config.get('duckdb_api') });
  return { db, connections: new Set() };
}

async function connect(owner: Instance): Promise<Connection> {
  if (!owner.db) throw new Error('Database closed');
  const connection = { owner, native: owner.db.connect(), closed: false };
  owner.connections.add(connection);
  return connection;
}

const chunkSize = 2048;
function table(result: Result) {
  if (!result.table) throw new Error('Result closed');
  return result.table;
}

function value<T>(items: T[], index: number) {
  if (!Number.isSafeInteger(index) || index < 0 || index >= items.length)
    throw new RangeError('Column index out of range');
  return items[index];
}

function result_get_chunk(r: Result, index: number): Chunk {
  const t = table(r);
  const offset = index * chunkSize;
  if (!Number.isSafeInteger(index) || index < 0 || offset >= t.numRows)
    throw new RangeError('Chunk index out of range');
  return { table: t, offset, rows: Math.min(chunkSize, t.numRows - offset), types: r.types };
}

function data_chunk_get_vector(chunk: Chunk, index: number) {
  const logical = value(chunk.types, index);
  const vector = chunk.table.getChildAt(index)!;
  function getItem(i: number) {
    if (!Number.isSafeInteger(i) || i < 0 || i >= chunk.rows)
      throw new RangeError('Row index out of range');
    return vector.get(i + chunk.offset);
  }
  return {
    logical,
    itemCount: chunk.rows,
    getItem,
    toArray: () => Array.from({ length: chunk.rows }, (_, i) => getItem(i)),
  };
}

// Mount the read-only Arrow result behind the installed node-api reader.
// In particular, never fabricate a native pointer for a JS string or blob.
export function bindings(enums: Enums, version: string) {
  const { StatementType, Type, ResultType } = enums;
  function materialize(sql: string, data: Table): Result {
    const operation =
      sql
        .trimStart()
        .match(/^[a-z]+/i)?.[0]
        .toUpperCase() ?? '';
    const fields = data.schema.fields;
    const names = fields.map((field) => field.name);
    const ids = fields.map((field) => {
      const name = String(field.type);
      const type = types[name];
      if (!type) throw new Error('Unsupported DuckDB Arrow column type: ' + name);
      return Type[type];
    });
    const changed =
      ['INSERT', 'DELETE', 'UPDATE', 'MERGE'].includes(operation) &&
      names.length === 1 &&
      names[0] === 'Count' &&
      ids[0] === Type.BIGINT;
    return {
      table: data,
      names,
      types: ids,
      offset: 0,
      statement: StatementType[operation] ?? StatementType.INVALID,
      kind: changed ? ResultType.CHANGED_ROWS : ResultType.QUERY_RESULT,
      changes: changed ? Number(data.getChildAt(0)?.get(0) ?? 0) : 0,
    };
  }
  async function query(connection: Connection, sql: string) {
    return materialize(sql, active(connection).query(sql));
  }
  async function phinbelQuery(
    connection: Connection,
    sql: string,
    values: unknown,
    types: unknown,
  ) {
    if (
      types ||
      !Array.isArray(values) ||
      values.some(
        (v) =>
          v !== null &&
          typeof v !== 'string' &&
          typeof v !== 'boolean' &&
          !(typeof v === 'number' && Number.isFinite(v)),
      )
    )
      throw new Error(
        'DuckDB Wasm requires positional string, number, boolean or null arguments without type overrides',
      );
    const prepared = active(connection).prepare(sql);
    try {
      return materialize(sql, prepared.query(...values));
    } finally {
      prepared.close();
    }
  }
  return {
    ...enums,
    library_version: () => version,
    sizeof_bool: 1,
    create_config: () => new Map(),
    set_config,
    open,
    connect,
    disconnect_sync,
    close_sync,
    query,
    phinbelQuery,
    create_instance_cache: () => new Map(),
    get_or_create_from_cache: (_cache: unknown, path?: string, config?: Options) =>
      open(path, config),
    column_count: (r: Result) => r.names.length,
    column_name: (r: Result, index: number) => value(r.names, index),
    column_type: (r: Result, index: number) => value(r.types, index),
    column_logical_type: (r: Result, index: number) => value(r.types, index),
    get_type_id: (id: number) => id,
    logical_type_get_alias: () => null,
    result_is_streaming: () => false,
    result_return_type: (r: Result) => r.kind,
    result_statement_type: (r: Result) => r.statement,
    rows_changed: (r: Result) => r.changes,
    result_chunk_count: (r: Result) => Math.ceil(table(r).numRows / chunkSize),
    row_count: (r: Result) => table(r).numRows,
    result_get_chunk,
    vector_size: () => chunkSize,
    fetch_chunk: async (r: Result) =>
      r.offset * chunkSize < table(r).numRows ? result_get_chunk(r, r.offset++) : null,
    data_chunk_get_column_count: (c: Chunk) => c.types.length,
    data_chunk_get_size: (c: Chunk) => c.rows,
    data_chunk_get_vector,
    destroy_result_sync: (r: Result) => {
      r.table = undefined;
    },
  };
}
