// The default jieba-rs lexicon contains over 340k entries. Keep one
// UTF-16 buffer and offsets into it instead of allocating a trie of JS
// objects or keeping a 64 MiB Rust stack alongside the dictionary.
export class Table {
  readonly #text: string;
  readonly #offsets = new Map<string, number>();
  readonly lengths: number[];
  readonly total: number;
  readonly median: number;
  readonly average: number;

  constructor(source: Uint8Array, idf: boolean) {
    this.#text = new TextDecoder('utf-8', { fatal: true }).decode(source);
    const sizes = new Set<number>();
    const frequencies: number[] = [];
    let total = 0;
    for (const m of this.#text.matchAll(/^([^\s]+)[ \t]*([^\s]*)[^\r\n]*/gm)) {
      const word = m[1];
      const value = Number(m[2] || 1);
      if (!Number.isFinite(value) || value < 0 || (!idf && !Number.isSafeInteger(value)))
        throw new Error('Load dict failed');
      this.#offsets.set(word, m.index + word.length);
      sizes.add(word.length);
      if (idf) frequencies.push(value);
      total += value;
    }
    this.lengths = Array.from(sizes).sort((a, b) => a - b);
    this.total = total;
    this.average = total / Math.max(this.#offsets.size, 1);
    this.median = frequencies.sort((a, b) => a - b)[Math.floor((frequencies.length - 1) / 2)] ?? 0;
  }

  get(word: string) {
    const pos = this.#offsets.get(word);
    if (pos === undefined) return;
    const end = this.#text.indexOf('\n', pos);
    const [n, tag = ''] = this.#text
      .slice(pos, end < 0 ? undefined : end)
      .trim()
      .split(/\s+/);
    return { value: Number(n || 1), tag };
  }
}

export class Lexicon {
  readonly #tables: Table[] = [];
  readonly #user = new Map<string, { value: number; tag: string }>();
  lengths: number[] = [];
  total = 0;
  add(word: string, value: number, tag: string) {
    this.total += value - (this.get(word)?.value ?? 0);
    this.#user.set(word, { value, tag });
    if (!this.lengths.includes(word.length))
      this.lengths = [...this.lengths, word.length].sort((a, b) => a - b);
  }
  load(data: Uint8Array, idf = false) {
    const table = readTable(data, idf);
    if (this.#tables.includes(table)) return;
    this.#tables.unshift(table);
    this.total += table.total;
    this.lengths = [...new Set([...this.lengths, ...table.lengths])].sort((a, b) => a - b);
  }
  get average() {
    const first = this.#tables[0];
    return first?.average ?? 0;
  }
  get median() {
    return this.#tables[0]?.median ?? 0;
  }
  get(word: string) {
    const user = this.#user.get(word);
    if (user) return user;
    for (const table of this.#tables) {
      const entry = table.get(word);
      if (entry) return entry;
    }
  }
}

// Share immutable indexes when callers load the same dictionary object.
// Retain a private copy for comparison because Uint8Array can be mutated.
// Custom dictionaries and added words remain local to each instance.
const indexes = new WeakMap<Uint8Array, { bytes: Buffer; idf: boolean; table: Table }>();
function readTable(data: Uint8Array, idf: boolean) {
  if (!(data instanceof Uint8Array)) throw new TypeError('Expected dictionary bytes');
  const cached = indexes.get(data);
  if (cached && cached.idf === idf && cached.bytes.equals(data)) return cached.table;
  const table = new Table(data, idf);
  if (data.length > 65536) indexes.set(data, { bytes: Buffer.from(data), idf, table });
  return table;
}
