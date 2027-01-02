import { readFileSync } from 'node:fs';

import { Model } from './hmm.js';
import { Jieba } from './index.js';
import { Lexicon } from './table.js';

const files = {
  dict: 'jieba.dict.utf8',
  hmmDict: 'hmm_model.utf8',
  userDict: 'user.dict.utf8',
  idfDict: 'idf.utf8',
  stopWordDict: 'stop_words.utf8',
};
type Key = keyof typeof files;
type Inputs = Partial<Record<Key, string>>;
const path = (key: Key) => '/bundle/node_modules/nodejieba/submodules/cppjieba/dict/' + files[key];

function insert(api: Jieba, word: string, tag = 'x', freq = 100000) {
  if (!word || !Number.isSafeInteger(freq) || freq < 0) return false;
  api.dictionary.add(word, freq, tag);
  return true;
}

export function create(defaults: Record<Exclude<Key, 'hmmDict'>, () => Uint8Array>) {
  let api: Jieba;
  let loadBytes: (key: Key) => Uint8Array;
  const bytes = new Map<Key, Uint8Array>();
  let keywords: Lexicon | undefined;
  let stop: Set<string> | undefined;
  function filtered(text: string) {
    const tokens = current().cut(text, true);
    stop ??= new Set(Buffer.from(loadBytes('stopWordDict')).toString().split(/\r?\n/));
    return tokens.filter((word) => Array.from(word.trim()).length > 1 && !stop!.has(word));
  }
  function load(options: Inputs = {}) {
    function read(key: Key) {
      const file = options[key];
      if (file && file !== path(key)) return readFileSync(file);
      if (key === 'hmmDict') throw new Error('Expected a custom HMM file');
      let data = bytes.get(key);
      if (!data) {
        data = defaults[key]();
        bytes.set(key, data);
      }
      return data;
    }
    const next = Jieba.withDict(read('dict'));
    if (options.hmmDict && options.hmmDict !== path('hmmDict'))
      next.model = new Model(Buffer.from(read('hmmDict')).toString());
    for (const line of Buffer.from(read('userDict')).toString().split(/\r?\n/)) {
      const [word, second, tag] = line.trim().split(/\s+/);
      if (!word) continue;
      if (second && /^\d+$/.test(second)) insert(next, word, tag, Number(second));
      else insert(next, word, second);
    }
    loadBytes = read;
    keywords = undefined;
    stop = undefined;
    api = next;
    return true;
  }
  function current() {
    if (!api) load();
    return api;
  }
  return {
    DEFAULT_DICT: path('dict'),
    DEFAULT_HMM_DICT: path('hmmDict'),
    DEFAULT_USER_DICT: path('userDict'),
    DEFAULT_IDF_DICT: path('idfDict'),
    DEFAULT_STOP_WORD_DICT: path('stopWordDict'),
    load,
    cut: (text: string, hmm?: boolean) => current().cut(text, hmm),
    cutForSearch: (text: string, hmm?: boolean) => current().cutForSearch(text, hmm),
    cutHMM: (text: string) => current().segment(text, true, 0),
    cutSmall: (text: string, max: number) => current().segment(text, false, max),
    tag: (text: string) => current().tag(text, true),
    insertWord: (word: string, tag?: string) => insert(current(), word, tag),
    cutAll(text: string) {
      // CppJieba omits single characters covered by longer candidates.
      const table = current().dictionary;
      const result: string[] = [];
      let covered = 0;
      for (let i = 0; i < text.length; i++) {
        for (const n of table.lengths) {
          if (n <= 1) continue;
          if (i + n > text.length) break;
          const term = text.slice(i, i + n);
          if (table.get(term)) {
            result.push(term);
            covered = Math.max(covered, i + n);
          }
        }
        if (i >= covered) {
          const unit = String.fromCodePoint(text.codePointAt(i)!);
          result.push(unit);
          i += unit.length - 1;
        }
      }
      return result;
    },
    extract(text: string, top: number) {
      const counts = new Map<string, number>();
      for (const token of filtered(text)) counts.set(token, (counts.get(token) ?? 0) + 1);
      if (!keywords) {
        keywords = new Lexicon();
        keywords.load(loadBytes('idfDict'), true);
      }
      const index = keywords;
      return Array.from(counts, ([word, n]) => ({
        word,
        weight: n * (index.get(word)?.value ?? index.average),
      }))
        .sort((a, b) => b.weight - a.weight)
        .slice(0, top);
    },
    textRankExtract(text: string, top: number) {
      const terms = filtered(text);
      const nodes = new Map<string, Map<string, number>>();
      const degrees = new Map<string, number>();
      function edge(word: string, other: string) {
        let links = nodes.get(word);
        if (!links) {
          links = new Map();
          nodes.set(word, links);
        }
        links.set(other, (links.get(other) ?? 0) + 1);
        degrees.set(word, (degrees.get(word) ?? 0) + 1);
      }
      // CppJieba uses the next four non-stop words for co-occurrences.
      for (let i = 0; i < terms.length; i++) {
        for (let k = i + 1; k < Math.min(terms.length, i + 5); k++) {
          edge(terms[i], terms[k]);
          edge(terms[k], terms[i]);
        }
      }
      if (!nodes.size) return terms.length ? [{ word: terms[0], weight: 0 }].slice(0, top) : [];
      const keys = [...nodes.keys()].sort();
      const ranks = new Map(keys.map((key) => [key, 1 / keys.length]));
      for (let step = 0; step < 10; step++) {
        for (const key of keys) {
          let sum = 0;
          for (const [other, count] of nodes.get(key)!)
            sum += (ranks.get(other)! * count) / degrees.get(other)!;
          ranks.set(key, 0.15 + 0.85 * sum);
        }
      }
      const order = Array.from(ranks, ([word, weight]) => ({ word, weight })).sort(
        (a, b) => b.weight - a.weight,
      );
      const low = order.at(-1)!.weight / 10;
      const high = order[0].weight;
      return order
        .slice(0, top)
        .map(({ word, weight }) => ({ word, weight: (weight - low) / (high - low) }));
    },
  };
}
