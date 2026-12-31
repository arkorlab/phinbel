type Value = string | number | bigint | Uint8Array | null;

function cell(value: unknown): Value {
  if (value === null || typeof value === 'number' || typeof value === 'string') return value;
  if (typeof value === 'bigint') {
    if (BigInt.asIntN(64, value) !== value)
      throw new RangeError('BigInt value is out of range for a 64-bit integer');
    return value;
  }
  if (value instanceof Uint8Array) return new Uint8Array(value);
  throw new TypeError('SQLite only supports binding numbers, strings, bigints, buffers and null');
}

// SQLite numbers anonymous parameters from the largest index seen so far.
// Skip literals, identifiers and comments. A repeated named parameter reuses
// its first slot, while each sigil is a distinct name to SQLite.
const tokens =
  /'(?:''|[^'])*'|"(?:""|[^"])*"|\x60(?:\x60\x60|[^\x60])*\x60|\[[^\]]*\]|--[^\n]*|\/\*[\s\S]*?(?:\*\/|$)|\?(\d*)|([:@$][\w$\u0080-\uffff]+(?:::[\w$\u0080-\uffff]+)*(?:\([^)]*\))?)/gu;
function slots(sql: string) {
  const names = new Map<string, number>();
  const result: (string | undefined)[] = [];
  for (const match of sql.matchAll(tokens)) {
    if (match[1] !== undefined) {
      if (!match[1]) result.push(undefined);
      else {
        const index = Number(match[1]) - 1;
        if (index < 0 || index >= 32766) throw new RangeError('Invalid SQLite parameter number');
        result[index] ??= match[1];
      }
    } else if (match[2] && !names.has(match[2])) {
      // A dollar sign within a bare identifier is not a placeholder.
      if (match[2][0] === '$' && /[\w$\u0080-\uffff]/u.test(sql[match.index! - 1] ?? '')) continue;
      names.set(match[2], result.length);
      result.push(match[2].slice(1));
    }
  }
  return result;
}

function bind(slots: (string | undefined)[], args: unknown[]) {
  const positional: unknown[] = [];
  let named: Record<string, unknown> | undefined;
  for (const arg of args) {
    if (Array.isArray(arg)) positional.push(...arg);
    else if (arg && typeof arg === 'object' && !(arg instanceof Uint8Array)) {
      if (named) throw new TypeError('SQLite accepts only one named parameter object');
      named = arg as Record<string, unknown>;
    } else positional.push(arg);
  }
  let i = 0;
  const values: Value[] = [];
  for (const name of slots) {
    if (name === undefined) {
      if (i === positional.length) throw new RangeError('Too few parameter values were provided');
      values.push(cell(positional[i++]));
    } else {
      if (!named || !Object.hasOwn(named, name))
        throw new RangeError('Missing named parameter "' + name + '"');
      values.push(cell(named[name]));
    }
  }
  if (i < positional.length) throw new RangeError('Too many parameter values were provided');
  return values;
}
export = { slots, bind };
