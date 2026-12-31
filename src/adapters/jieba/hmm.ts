import { gunzipSync } from 'node:zlib';

// CppJieba's published four-state model. Positions are beginning, end,
// middle and single. Decode it only when an unseen word needs segmentation.
export class Model {
  readonly #start: number[];
  readonly #transitions: number[][];
  readonly #emissions: Map<string, number>[];

  constructor(data: string) {
    const rows = data.split(/\r?\n/).filter((row) => row && !row.startsWith('#'));
    if (rows.length !== 9) throw new Error('Invalid Jieba HMM model');
    const numbers = (row: string) => row.trim().split(/\s+/).map(Number);
    this.#start = numbers(rows[0]);
    this.#transitions = rows.slice(1, 5).map(numbers);
    this.#emissions = rows.slice(5).map(
      (row) =>
        new Map(
          row.split(',').map((pair) => {
            const [word, n] = pair.split(':');
            return [word, Number(n)];
          }),
        ),
    );
  }

  cut(text: string) {
    const chars = Array.from(text);
    if (chars.length <= 1) return chars;
    const back = new Uint8Array(chars.length * 4);
    let scores = this.#start.map((p, i) => p + (this.#emissions[i].get(chars[0]) ?? -3.14e100));
    for (let i = 1; i < chars.length; i++) {
      scores = this.#emissions.map((distribution, state) => {
        let best = -Infinity;
        for (let prev = 0; prev < 4; prev++) {
          const p = scores[prev] + this.#transitions[prev][state];
          if (p > best) {
            best = p;
            back[i * 4 + state] = prev;
          }
        }
        return best + (distribution.get(chars[i]) ?? -3.14e100);
      });
    }
    const words: string[] = [];
    let end = chars.length;
    for (let i = chars.length - 1, state = scores[1] > scores[3] ? 1 : 3; i >= 0; i--) {
      if (state === 0 || state === 3) {
        words.push(chars.slice(i, end).join(''));
        end = i;
      }
      state = back[i * 4 + state];
    }
    if (end) words.push(chars.slice(0, end).join(''));
    return words.reverse();
  }
}

let model: Model | undefined;
export function defaultModel() {
  return (model ??= new Model(
    gunzipSync(Buffer.from(require('../portable/jieba-hmm.cjs'), 'base64')).toString(),
  ));
}
