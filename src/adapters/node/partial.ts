import assert from 'node:assert';

// Workerd's assertion compares arrays by index, including inside other
// containers. Node looks for an ordered subsequence. Walk these containers
// here and delegate specialized values (views, dates, regexps, errors) to
// the runtime's assertion.
function native(actual: unknown, expected: unknown) {
  try {
    assert.partialDeepStrictEqual(actual, expected);
    return true;
  } catch (error) {
    if (error instanceof assert.AssertionError && error.operator === 'partialDeepStrictEqual')
      return false;
    throw error;
  }
}

function index(key: PropertyKey): key is string {
  return typeof key === 'string' && String(Number(key) >>> 0) === key && key !== '4294967295';
}

export function partial(actual: unknown, expected: unknown): boolean {
  const active = new Map<object, object>();
  function matches(a: unknown, b: unknown): boolean {
    if (Object.is(a, b)) return true;
    if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') return false;
    const tag = Object.prototype.toString.call(b);
    if (Object.prototype.toString.call(a) !== tag) return false;
    if (active.has(b)) return active.get(b) === a;
    active.set(b, a);
    try {
      if (Array.isArray(a) && Array.isArray(b)) {
        if (a.length < b.length) return false;
        const keys = Object.keys(a).filter(index);
        let pos = 0;
        for (const key of Object.keys(b)) {
          if (!index(key)) continue;
          while (pos < keys.length && !matches(a[+keys[pos]], b[+key])) pos++;
          if (pos++ === keys.length) return false;
        }
      } else if ((a instanceof Map && b instanceof Map) || (a instanceof Set && b instanceof Set)) {
        if (a.size < b.size) return false;
        const entries = [...a.entries()];
        for (const [key, value] of b.entries()) {
          const found = entries.findIndex(
            ([other, item]) => matches(other, key) && (b instanceof Set || matches(item, value)),
          );
          if (found < 0) return false;
          entries.splice(found, 1);
        }
      } else if (tag !== '[object Object]') return native(a, b);
      for (const key of Reflect.ownKeys(b)) {
        if (Array.isArray(b) && index(key)) continue;
        if (!Object.prototype.propertyIsEnumerable.call(b, key)) continue;
        if (!Object.hasOwn(a, key) || !matches(Reflect.get(a, key), Reflect.get(b, key)))
          return false;
      }
      return true;
    } finally {
      active.delete(b);
    }
  }
  return matches(actual, expected);
}
