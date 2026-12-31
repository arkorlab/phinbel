import { type RE2 as Engine } from 're2-wasm';
const { RE2: WasmRE2 } = require('re2-wasm') as typeof import('re2-wasm');

// node-re2 always works in Unicode mode, also when the u flag is omitted.
// Never fall back to the host RegExp engine for an unsupported expression.
class PortableRE2 extends WasmRE2 {
  constructor(input: string | RegExp | Engine | Buffer = '', flags?: string) {
    const value = Buffer.isBuffer(input) ? input.toString() : input;
    const options = flags ?? (typeof value === 'string' ? '' : value.flags);
    if (/[^gimsuy]/.test(options) || new Set(options).size !== options.length)
      throw new SyntaxError('Invalid regular expression flags');
    super(value, options.includes('u') ? options : options + 'u');
  }
  // re2-wasm reports Unicode code point offsets. JS string APIs use
  // UTF-16 code units, including for sticky and zero-width matches.
  override exec(value: string | Buffer) {
    if (Buffer.isBuffer(value)) throw new TypeError('RE2.exec requires string input in Workers');
    const text = String(value);
    const stateful = this.global || this.sticky;
    const requested = stateful ? Math.max(0, Math.floor(Number(this.lastIndex)) || 0) : 0;
    if (requested > text.length) {
      this.lastIndex = 0;
      return null;
    }
    let units = 0,
      points = 0;
    while (units < requested) {
      const count = (text.codePointAt(units) ?? 0) > 0xffff ? 2 : 1;
      if (units + count > requested) break;
      units += count;
      points++;
    }
    if (stateful) this.lastIndex = points;
    const result = super.exec(text);
    if (!result) return null;
    while (points < result.index && units < text.length) {
      units += (text.codePointAt(units) ?? 0) > 0xffff ? 2 : 1;
      points++;
    }
    result.index = units;
    if (stateful) this.lastIndex = units + result[0]!.length;
    return result;
  }
  override test(value: string | Buffer) {
    return this.exec(String(value)) !== null;
  }

  // The standard string algorithms call this.exec and advance past empty
  // matches. Their iterators/splitters must also use RE2 for every clone.
  static get [Symbol.species]() {
    return PortableRE2;
  }
  override [Symbol.match](text: string) {
    return Reflect.apply(RegExp.prototype[Symbol.match], this, [text]);
  }
  override [Symbol.replace](text: string, replacer: Parameters<Engine['replace']>[1]) {
    return Reflect.apply(RegExp.prototype[Symbol.replace], this, [text, replacer]);
  }
  override [Symbol.split](text: string, limit?: number) {
    return Reflect.apply(RegExp.prototype[Symbol.split], this, [text, limit]);
  }
  override [Symbol.search](text: string) {
    return Reflect.apply(RegExp.prototype[Symbol.search], this, [text]);
  }
  [Symbol.matchAll](input: string) {
    return Reflect.apply(RegExp.prototype[Symbol.matchAll], this, [input]);
  }
  matchAll(input: string) {
    return this[Symbol.matchAll](input);
  }
}
const RE2 = Object.assign(
  new Proxy(PortableRE2, {
    apply(_target, _receiver, args) {
      return new PortableRE2(args[0], args[1]);
    },
  }),
  { RE2: PortableRE2 },
);
RE2.RE2 = RE2;
export = RE2;
