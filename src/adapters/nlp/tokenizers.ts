import { readFileSync } from 'node:fs';

import { Tokenizer as Portable } from '@huggingface/tokenizers';

type Input = string | [string, string];
type Padding = {
  direction?: 'left' | 'right';
  padId?: number;
  padTypeId?: number;
  padToken?: string;
  length?: number;
  padToMultipleOf?: number;
};
type Truncation = {
  maxLength: number;
  direction?: 'left' | 'right';
  strategy?: 'longest_first' | 'only_first' | 'only_second';
};
interface Options {
  addSpecialTokens?: boolean;
  encodeSpecialTokens?: boolean;
  padding?: false | Padding;
  truncation?: false | Truncation;
}

function natural(n: number) {
  if (!Number.isSafeInteger(n) || n < 0) throw new RangeError('Expected a nonnegative integer');
  return n;
}
export class Encoding {
  constructor(
    readonly ids: Uint32Array,
    readonly typeIds: Uint32Array,
    readonly attentionMask: Uint32Array,
  ) {}
  get length() {
    return this.ids.length;
  }
}

export class Tokenizer {
  readonly #model: Portable;
  readonly #special = new Set<number>();
  readonly #padding?: Padding;
  readonly #truncation?: Truncation;
  private constructor(data: any) {
    if (!data?.model || (data.version && data.version !== '1.0'))
      throw new Error('Expected a Hugging Face tokenizer.json 1.0 model');
    const { padding, truncation, added_tokens } = data;
    for (const token of added_tokens ?? []) if (token.special) this.#special.add(token.id);
    if (padding)
      this.#padding = {
        length: padding.strategy?.Fixed,
        direction: padding.direction?.toLowerCase(),
        padId: padding.pad_id,
        padTypeId: padding.pad_type_id,
        padToken: padding.pad_token,
        padToMultipleOf: padding.pad_to_multiple_of,
      };
    if (truncation)
      this.#truncation = {
        maxLength: truncation.max_length,
        direction: truncation.direction?.toLowerCase(),
        strategy: truncation.strategy?.replace(/([a-z])([A-Z])/g, '$1_$2').toLowerCase(),
      };
    this.#model = new Portable({ ...data, truncation: null, padding: null }, {});
  }
  static fromJson(json: string) {
    return new Tokenizer(JSON.parse(json));
  }
  static fromFile(path: string) {
    return this.fromJson(readFileSync(path, 'utf8'));
  }
  static async fromPretrained() {
    throw new Error(
      'Load a trusted tokenizer.json with Tokenizer.fromJson or fromFile in a Worker',
    );
  }
  #encode(inputs: Input[], options: Options = {}) {
    if (options.encodeSpecialTokens)
      throw new Error('Encoding special tokens as text is unavailable');
    const truncation = options.truncation ?? this.#truncation;
    if (truncation && truncation.direction === 'left')
      throw new Error('Left truncation is unavailable');
    const encoded = inputs.map((input) => {
      const [text, pair] = typeof input === 'string' ? [input] : input;
      return this.#model.encode(text, {
        text_pair: pair,
        add_special_tokens: options.addSpecialTokens ?? true,
        return_token_type_ids: true,
        truncation: truncation ? (truncation.strategy ?? 'longest_first') : false,
        max_length: truncation ? natural(truncation.maxLength) : null,
      });
    });
    const pad = options.padding ?? this.#padding;
    if (pad) {
      let target = natural(pad.length ?? encoded.reduce((n, e) => Math.max(n, e.ids.length), 0));
      if (pad.padToMultipleOf != null) {
        const multiple = natural(pad.padToMultipleOf);
        if (multiple === 0) throw new RangeError('Expected a positive padding multiple');
        target = Math.ceil(target / multiple) * multiple;
      }
      for (const value of encoded) {
        const count = target - value.ids.length;
        if (count <= 0) continue;
        const fill = <T>(items: T[], v: T) => {
          const extra = Array<T>(count).fill(v);
          return pad.direction === 'left' ? extra.concat(items) : items.concat(extra);
        };
        value.ids = fill(value.ids, pad.padId ?? 0);
        value.tokens = fill(value.tokens, pad.padToken ?? '[PAD]');
        value.token_type_ids = fill(value.token_type_ids, pad.padTypeId ?? 0);
        value.attention_mask = fill(value.attention_mask, 0);
      }
    }
    return encoded;
  }
  encode(input: Input, options?: Options) {
    return this.encodeBatch([input], options)[0];
  }
  tokenize(input: Input, options?: Options) {
    return this.#encode([input], options)[0].tokens;
  }
  encodeBatch(inputs: Input[], options?: Options) {
    return this.#encode(inputs, options).map(
      (e) =>
        new Encoding(
          Uint32Array.from(e.ids),
          Uint32Array.from(e.token_type_ids),
          Uint32Array.from(e.attention_mask),
        ),
    );
  }
  encodeBytesInto(text: Uint8Array, out: Uint32Array, options?: Options) {
    const { ids } = this.encode(new TextDecoder('utf-8', { fatal: true }).decode(text), options);
    if (out.length < ids.length)
      throw new RangeError('need ' + ids.length + ' ids, buffer holds ' + out.length);
    out.set(ids);
    return ids.length;
  }
  decode(ids: Uint32Array, skipSpecialTokens = true) {
    if (!ids.length) return '';
    return this.#model.decode(Array.from(ids), {
      skip_special_tokens: skipSpecialTokens,
      clean_up_tokenization_spaces: false,
    });
  }
  decodeTokens(ids: Uint32Array, skipSpecialTokens = false) {
    const result: string[] = [];
    for (const id of ids) {
      if (skipSpecialTokens && this.#special.has(id)) continue;
      const token = this.#model.id_to_token(id);
      if (token !== undefined) result.push(token);
    }
    return result;
  }
}

export const getMaxThreads = () => 1;
export function setMaxThreads(threads: number) {
  if (threads !== 1) throw new Error('Workers run tokenization on a single thread');
}
