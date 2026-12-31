import {
  get_encoding,
  encoding_for_model,
  type Tiktoken,
  type TiktokenEncoding,
  type TiktokenModel,
} from 'tiktoken';

const free = new FinalizationRegistry<Tiktoken>((encoder) => encoder.free());

export class Encoding {
  readonly #encoder: Tiktoken;
  constructor(encoder: Tiktoken) {
    this.#encoder = encoder;
    free.register(this, encoder);
  }
  encode(text: string) {
    return Array.from(this.#encoder.encode(text));
  }
  decode(tokens: number[]) {
    for (const id of tokens)
      if (!Number.isInteger(id) || id < 0 || id > 0xffffffff)
        throw new RangeError('Invalid token ID');
    return new TextDecoder().decode(this.#encoder.decode(Uint32Array.from(tokens)));
  }
  encodeBatch(texts: string[]) {
    return texts.map((text) => this.encode(text));
  }
}

export function getEncoding(name: TiktokenEncoding) {
  return new Encoding(get_encoding(name));
}
export function encodingForModel(model: TiktokenModel) {
  return new Encoding(encoding_for_model(model));
}
export default { Encoding, getEncoding, encodingForModel };
