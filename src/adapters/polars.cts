// Primitive, eager Series and DataFrames for nodejs-polars. The published
// JS constructors, schema handling, proxies and selectors remain in use.
// There is no Rust lazy engine or expression compiler on this path.
type Cell = string | number | bigint | boolean | null;
type Type = { variant: string };

function checked(value: Cell, kind: string): Cell {
  if (value == null) return null;
  if (
    (kind === 'String' && typeof value === 'string') ||
    (kind === 'Bool' && typeof value === 'boolean')
  )
    return value;
  if (kind === 'Float32' || kind === 'Float64') {
    if (typeof value === 'number') return kind === 'Float32' ? Math.fround(value) : value;
  } else if (/^(?:U?Int)(8|16|32|64)$/.test(kind)) {
    const unsigned = kind.startsWith('U');
    const width = parseInt(kind.replace(/^\D+/, ''), 10);
    if (typeof value === 'bigint' || (typeof value === 'number' && Number.isSafeInteger(value))) {
      const n = BigInt(value);
      if ((unsigned ? BigInt.asUintN(width, n) : BigInt.asIntN(width, n)) !== n)
        throw new RangeError('Value out of range for ' + kind);
      return width === 64 ? n : Number(n);
    }
  }
  throw new TypeError('Unsupported value or cast for ' + kind);
}

function range(n: number, offset: number, length?: number) {
  const start = offset < 0 ? Math.max(0, n + offset) : Math.min(n, offset);
  return [start, length === undefined ? n : start + length] as const;
}

class Column {
  readonly values: Cell[];
  constructor(
    public name: string,
    items: ArrayLike<Cell>,
    readonly dtype: string,
  ) {
    this.values = Array.from(items, (item) => checked(item, dtype));
  }
  get(index: number) {
    const result = this.values.at(index);
    if (result === undefined) throw new RangeError('Series index out of bounds');
    return result;
  }
  len() {
    return this.values.length;
  }
  toArray() {
    return this.values.slice();
  }
  clone() {
    return new Column(this.name, this.values, this.dtype);
  }
  rename(name: string) {
    this.name = name;
  }
  cast(dtype: Type) {
    return new Column(this.name, this.values, dtype.variant);
  }
  select(items: Cell[]) {
    return new Column(this.name, items, this.dtype);
  }
  slice(offset: number, length?: number) {
    return this.select(this.values.slice(...range(this.len(), offset, length)));
  }
  head(n: number) {
    return this.select(this.values.slice(0, n));
  }
  tail(n: number) {
    return this.select(n === 0 ? [] : this.values.slice(-n));
  }
  reverse() {
    return this.select(this.toArray().reverse());
  }
  unique() {
    return this.select([...new Set(this.values)]);
  }
  uniqueStable() {
    return this.unique();
  }
  nUnique() {
    return new Set(this.values).size;
  }
  nullCount() {
    return this.values.reduce<number>((n, v) => (v === null ? n + 1 : n), 0);
  }
  isNull() {
    return new Column(
      this.name,
      this.values.map((v) => v === null),
      'Bool',
    );
  }
  isNotNull() {
    return new Column(
      this.name,
      this.values.map((v) => v !== null),
      'Bool',
    );
  }
  dropNulls() {
    return this.select(this.values.filter((v) => v !== null));
  }
  filter(mask: Column) {
    if (mask.dtype !== 'Bool' || mask.len() !== this.len())
      throw new TypeError('Filter requires one boolean per row');
    return this.select(this.values.filter((_, i) => mask.values[i]));
  }
  sum() {
    if (this.dtype === 'String') throw new TypeError('sum is not supported for strings');
    if (this.dtype.endsWith('Int64')) {
      const n = this.values.reduce<bigint>((acc, v) => acc + BigInt(v ?? 0), 0n);
      if (!Number.isSafeInteger(Number(n)))
        throw new RangeError('Series sum exceeds safe integer precision');
      return Number(n);
    }
    const sum = this.values.reduce<number>((n, v) => n + Number(v), 0);
    // nodejs-polars 0.26.2's native Series.sum converts a Bool total back
    // to a boolean (only 1 is true). DataFrame.sum has a different dtype.
    return this.dtype === 'Bool' ? sum === 1 : sum;
  }
  mean() {
    const count = this.len() - this.nullCount();
    if (this.dtype === 'String' || !count) return null;
    return this.values.reduce<number>((n, v) => n + Number(v), 0) / count;
  }
  private extreme(max: boolean) {
    if (this.dtype === 'String') return null;
    let result: Cell = null;
    for (const v of this.values) {
      if (v !== null && (result === null || (max ? v > result : v < result))) result = v;
    }
    return typeof result === 'bigint' ? Number(result) : result;
  }
  min() {
    return this.extreme(false);
  }
  max() {
    return this.extreme(true);
  }
  sort(descending = false, nullsLast = false) {
    return this.select(
      this.toArray().sort((a, b) => {
        if (a === b) return 0;
        if (a === null) return nullsLast ? 1 : -1;
        if (b === null) return nullsLast ? -1 : 1;
        const direction = descending ? -1 : 1;
        if (Number.isNaN(a)) return Number.isNaN(b) ? 0 : direction;
        if (Number.isNaN(b)) return -direction;
        return a < b ? -direction : direction;
      }),
    );
  }
}

class JsDataFrame {
  private readonly data: Column[];
  constructor(columns: Column[]) {
    if (new Set(columns.map((c) => c.name)).size !== columns.length)
      throw new Error('Duplicate column');
    if (columns.some((c) => c.len() !== columns[0].len()))
      throw new RangeError('Columns differ in length');
    this.data = columns.map((c) => c.clone());
  }
  get width() {
    return this.data.length;
  }
  get height() {
    return this.data[0]?.len() ?? 0;
  }
  get shape() {
    return { height: this.height, width: this.width };
  }
  get columns() {
    return this.data.map((c) => c.name);
  }
  set columns(names: string[]) {
    if (names.length !== this.width || new Set(names).size !== names.length)
      throw new Error('Invalid column names');
    this.data.forEach((c, i) => c.rename(names[i]));
  }
  getColumns() {
    return this.data.map((c) => c.clone());
  }
  dtypes() {
    return this.data.map((c) => c.dtype);
  }
  column(name: string) {
    const result = this.data.find((c) => c.name === name);
    if (!result) throw new Error('Unknown column: ' + name);
    return result.clone();
  }
  selectAtIdx(index: number) {
    const result = this.data.at(index);
    if (!result) throw new RangeError('Column index out of bounds');
    return result.clone();
  }
  findIdxByName(name: string) {
    return this.columns.indexOf(name);
  }
  toRow(index: number) {
    return this.data.map((c) => c.get(index));
  }
  toRows() {
    return Array.from({ length: this.height }, (_, i) => this.toRow(i));
  }
  toRowsCb(cb: (row: Cell[]) => void) {
    for (let i = 0; i < this.height; i++) cb(this.toRow(i));
  }
  toObjects() {
    return Array.from({ length: this.height }, (_, i) =>
      Object.fromEntries(this.data.map((c) => [c.name, c.get(i)])),
    );
  }
  clone() {
    return new JsDataFrame(this.data);
  }
  select(names: string[]) {
    return new JsDataFrame(names.map((n) => this.column(n)));
  }
  drop(name: string) {
    return this.dropMany([name]);
  }
  dropMany(names: string[]) {
    for (const name of names) this.column(name);
    return this.select(this.columns.filter((n) => !names.includes(n)));
  }
  filter(mask: Column) {
    return new JsDataFrame(this.data.map((c) => c.filter(mask)));
  }
  dropNulls(names = this.columns) {
    const subset = names.map((n) => this.column(n));
    return this.filter(
      new Column(
        '',
        Array.from({ length: this.height }, (_, i) => subset.every((c) => c.get(i) !== null)),
        'Bool',
      ),
    );
  }
  slice(offset: number, length?: number) {
    return new JsDataFrame(this.data.map((c) => c.slice(offset, length)));
  }
  head(length: number) {
    return new JsDataFrame(this.data.map((c) => c.head(length)));
  }
  tail(length: number) {
    return new JsDataFrame(this.data.map((c) => c.tail(length)));
  }
}

function fromRows(rows: Record<string, Cell>[], schema?: Record<string, Type>) {
  const matrix = Array.isArray(rows[0]);
  const keys = Object.keys(rows[0] ?? {});
  if (
    rows.some(
      (row) => Object.keys(row).length !== keys.length || keys.some((k) => !Object.hasOwn(row, k)),
    )
  )
    throw new TypeError('Expected consistent row fields');
  return new JsDataFrame(
    keys.map((key) => {
      const name = matrix ? 'column_' + key : key;
      const items = rows.map((row) => row[key]);
      const type = typeof items.find((v) => v != null);
      const inferred =
        type === 'boolean'
          ? 'Bool'
          : type === 'string'
            ? 'String'
            : type === 'bigint'
              ? 'UInt64'
              : 'Float64';
      return new Column(name, items, schema?.[name]?.variant ?? inferred);
    }),
  );
}

const kinds = {
  F64: 'Float64',
  F32: 'Float32',
  I8: 'Int8',
  I16: 'Int16',
  I32: 'Int32',
  I64: 'Int64',
  U8: 'UInt8',
  U16: 'UInt16',
  U32: 'UInt32',
  U64: 'UInt64',
  Bool: 'Bool',
  Str: 'String',
};
const JsSeries: Record<string, (name: string, values: ArrayLike<Cell>) => Column> = {};
const getters: Record<string, (column: Column, index: number) => Cell> = {};
for (const [suffix, type] of Object.entries(kinds)) {
  JsSeries['newOpt' + suffix] = (name, items) => new Column(name, items, type);
  getters['seriesGet' + suffix] = (col, i) => col.get(i);
  const array =
    type === 'Int64' ? 'Bigint64' : type === 'UInt64' ? 'Biguint64' : type.replace('UInt', 'Uint');
  JsSeries['new' + array + 'Array'] = JsSeries['newOpt' + suffix];
}
JsSeries.newUint8ClampedArray = JsSeries.newOptU8;
export = { JsDataFrame, JsSeries, fromRows, version: () => '0.26.2 (Phinbel JS)', ...getters };
