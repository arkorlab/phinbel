import { Model, defaultModel } from './hmm.js';
import { Lexicon } from './table.js';

const decode = new TextDecoder('utf-8', { fatal: true });
type Text = string | Uint8Array;
function string(text: Text) {
  return typeof text === 'string' ? text : decode.decode(text);
}

// Segment a block on the maximum-likelihood route through all dictionary
// matches. Only single-character stretches need the unknown-word model.
function route(block: string, lexicon: Lexicon, limit: number) {
  const score = new Float64Array(block.length + 1);
  const next = new Uint32Array(block.length);
  const logTotal = Math.log(lexicon.total || 1);
  for (let i = block.length - 1; i >= 0; i--) {
    const unit = block.codePointAt(i)! > 0xffff ? 2 : 1;
    let best = -Infinity;
    for (const n of lexicon.lengths) {
      if (n > limit || n + i > block.length) break;
      const frequency = lexicon.get(block.slice(i, i + n))?.value;
      if (!frequency) continue;
      const p = Math.log(frequency) - logTotal + score[i + n];
      if (p >= best) {
        best = p;
        next[i] = i + n;
      }
    }
    if (!next[i]) {
      best = score[i + unit] - logTotal;
      next[i] = i + unit;
    }
    score[i] = best;
  }
  const words: string[] = [];
  for (let i = 0; i < block.length; i = next[i]) words.push(block.slice(i, next[i]));
  return words;
}

function fallback(block: string, model?: Model) {
  const result: string[] = [];
  const pattern = model ? /\p{Script=Han}+|[A-Za-z0-9]+(?:\.[0-9]+)?%?|./gu : /[A-Za-z0-9]+|./gu;
  for (const [word] of block.matchAll(pattern)) {
    if (model && /^\p{Script=Han}/u.test(word)) {
      for (const token of model.cut(word)) result.push(token);
    } else result.push(word);
  }
  return result;
}

export class Jieba {
  readonly dictionary = new Lexicon();
  model?: Model;
  static withDict(data: Uint8Array) {
    const api = new Jieba();
    api.loadDict(data);
    return api;
  }
  loadDict(data: Uint8Array) {
    this.dictionary.load(data);
  }
  cut(sentence: Text, hmm?: boolean | null) {
    return this.segment(string(sentence), hmm ?? false, Infinity);
  }
  segment(text: string, hmm: boolean, limit: number) {
    const result: string[] = [];
    const model = hmm ? (this.model ?? defaultModel()) : undefined;
    for (const [block] of text.matchAll(/[\p{Script=Han}a-zA-Z0-9+#&._%\-]+|\r\n|[^]/gu)) {
      if (block.length === 1 || block === '\r\n') {
        result.push(block);
        continue;
      }
      const words = route(block, this.dictionary, limit);
      let unknown = '';
      function flush() {
        for (const part of fallback(unknown, model)) result.push(part);
        unknown = '';
      }
      for (const word of words) {
        if (word.length === 1) {
          unknown += word;
          continue;
        }
        if (unknown) flush();
        result.push(word);
      }
      if (unknown) flush();
    }
    return result;
  }
  async cutAsync(sentence: Text, hmm?: boolean | null, signal?: AbortSignal | null) {
    signal?.throwIfAborted();
    return this.cut(sentence, hmm);
  }
  cutAll(sentence: Text) {
    const words: string[] = [];
    for (const [block] of string(sentence).matchAll(/[\p{Script=Han}+#]+|[a-zA-Z0-9]+|[^]/gu)) {
      if (!/\p{Script=Han}/u.test(block)) {
        words.push(block);
        continue;
      }
      for (let i = 0; i < block.length; i++) {
        for (const n of this.dictionary.lengths) {
          if (i + n > block.length) break;
          const word = block.slice(i, i + n);
          if (this.dictionary.get(word)) words.push(word);
        }
      }
    }
    return words;
  }
  cutForSearch(sentence: Text, hmm?: boolean | null) {
    const words: string[] = [];
    for (const word of this.cut(sentence, hmm)) {
      for (const n of [2, 3]) {
        if (word.length <= n) break;
        for (let i = 0; i <= word.length - n; i++) {
          const piece = word.slice(i, i + n);
          if (this.dictionary.get(piece)) words.push(piece);
        }
      }
      words.push(word);
    }
    return words;
  }
  tag(sentence: Text, hmm?: boolean | null) {
    return this.cut(sentence, hmm).map((word) => ({
      word,
      tag:
        this.dictionary.get(word)?.tag ??
        (/^[0-9.]+$/.test(word) ? 'm' : /[a-zA-Z]/.test(word) ? 'eng' : 'x'),
    }));
  }
}

interface Config {
  stopWords?: Set<string>;
  minKeywordLength?: number;
  useHmm?: boolean;
}

export class TfIdf {
  readonly #table = new Lexicon();
  #config: Config = {};
  static withDict(data: Uint8Array) {
    const api = new TfIdf();
    api.loadDict(data);
    return api;
  }
  loadDict(data: Uint8Array) {
    this.#table.load(data, true);
  }
  setConfig(config: Config) {
    this.#config = config;
  }
  extractKeywords(jieba: Jieba, sentence: string, topK: number, allowedPos?: string[] | null) {
    const counts = new Map<string, number>();
    let total = 0;
    for (const { word, tag } of jieba.tag(sentence, this.#config.useHmm)) {
      if (
        (allowedPos?.length && !allowedPos.includes(tag)) ||
        Array.from(word.trim()).length < (this.#config.minKeywordLength ?? 2) ||
        this.#config.stopWords?.has(word)
      )
        continue;
      total++;
      counts.set(word, (counts.get(word) ?? 0) + 1);
    }
    return Array.from(counts, ([keyword, n]) => ({
      keyword,
      weight: (n * (this.#table.get(keyword)?.value ?? this.#table.median)) / total,
    }))
      .sort((a, b) => b.weight - a.weight)
      .slice(0, topK);
  }
}
