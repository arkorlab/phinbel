// Lindera offsets refer to UTF-8 bytes, even though JS strings use UTF-16.
// Keep both boundaries at a deletion: the previous token ends before it
// and the next token starts on the far side.
type Span = { at: number; end: number; from: number; to: number };
const utf8 = new TextEncoder();
type Part = [string, string];

function filtered(parts: Iterable<Part>) {
  let text = '',
    at = 0,
    from = 0;
  const spans: Span[] = [];
  for (const [original, replacement] of parts) {
    const to = from + utf8.encode(original).length;
    const end = at + (original === replacement ? to - from : utf8.encode(replacement).length);
    const last = spans.at(-1);
    if (
      last &&
      ((to - from === end - at && last.end - last.at === last.to - last.from) ||
        (at === end && last.at === last.end))
    ) {
      last.to = to;
      last.end = end;
    } else spans.push({ from, to, at, end });
    text += replacement;
    at = end;
    from = to;
  }
  function correct(offset: number, start: boolean) {
    if (!Number.isInteger(offset) || offset < 0) throw new TypeError('Expected a byte offset');
    let low = 0,
      high = spans.length;
    while (low < high) {
      const index = (low + high) >>> 1;
      if (start ? spans[index].end <= offset : spans[index].end < offset) low = index + 1;
      else high = index;
    }
    const span = spans[low];
    if (!span) return from;
    if (span.at === span.end) return start ? span.to : span.from;
    return (
      span.from + Math.round(((offset - span.at) * (span.to - span.from)) / (span.end - span.at))
    );
  }
  return {
    text,
    correctStartOffset: (n: number) => correct(n, true),
    correctEndOffset: (n: number) => correct(n, false),
  };
}

function* normalize(text: string, form: string): Generator<Part> {
  const segments = new Intl.Segmenter('ja', { granularity: 'grapheme' }).segment(text);
  for (const { segment } of segments) yield [segment, segment.normalize(form)];
}

function* mapText(text: string, entries: [string, string][]): Generator<Part> {
  let cursor = 0,
    unchanged = 0;
  while (cursor < text.length) {
    const pair = entries.find(([match]) => text.startsWith(match, cursor));
    if (!pair) {
      cursor += text.codePointAt(cursor)! > 0xffff ? 2 : 1;
      continue;
    }
    if (cursor > unchanged) {
      const part = text.slice(unchanged, cursor);
      yield [part, part];
    }
    yield pair;
    cursor += pair[0].length;
    unchanged = cursor;
  }
  if (unchanged < text.length) {
    const part = text.slice(unchanged);
    yield [part, part];
  }
}

export class CharacterFilter {
  #parts: (text: string) => Iterable<Part>;
  constructor(kind: string, args?: { kind?: string; mapping?: Record<string, string> }) {
    if (kind === 'unicode_normalize') {
      const form = args?.kind;
      if (!form || !['nfc', 'nfkc', 'nfd', 'nfkd'].includes(form))
        throw new TypeError('Invalid normalization kind');
      this.#parts = (text) => normalize(text, form.toUpperCase());
    } else if (kind === 'mapping') {
      if (!args?.mapping) throw new TypeError('Expected a character mapping');
      const entries = Object.entries(args.mapping).sort(([a], [b]) => b.length - a.length);
      if (entries.some(([key, value]) => !key || typeof value !== 'string'))
        throw new TypeError('Invalid character mapping');
      this.#parts = (text) => mapText(text, entries);
    } else throw new Error('Unsupported Lindera character filter: ' + kind);
  }
  apply(text: string) {
    if (typeof text !== 'string') throw new TypeError('Expected text');
    return filtered(this.#parts(text));
  }
}
