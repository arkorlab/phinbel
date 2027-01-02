import { writeFileSync } from 'node:fs';

import { info, load, open, type Input } from './engine.js';

type Options = {
  firstPage?: number;
  lastPage?: number;
  userPassword?: string;
  ownerPassword?: string;
  encoding?: string;
  eol?: 'unix' | 'dos' | 'mac';
  noPageBreaks?: boolean;
  layout?: string;
  crop?: unknown;
  splitPages?: boolean;
};
type Callback<T> = (error: unknown, value?: T) => void;

async function pages(input: Input, options: Options = {}, signal?: AbortSignal) {
  signal?.throwIfAborted();
  if (options.encoding && !/^utf-?8$/i.test(options.encoding))
    throw new Error('Only UTF-8 text extraction is supported');
  if (options.crop || options.layout === 'htmlmeta')
    throw new Error('The Worker PDF reader extracts plain text from complete pages');
  const eol = options.eol === 'dos' ? '\r\n' : options.eol === 'mac' ? '\r' : '\n';
  return open(
    input,
    (doc) => {
      const first = Number(options.firstPage ?? 1);
      const last = Math.min(Number(options.lastPage ?? doc.getPageCount()), doc.getPageCount());
      if (!Number.isInteger(first) || !Number.isInteger(last) || first < 1 || first > last)
        throw new RangeError('Invalid page range');
      const parts: string[] = [];
      for (let n = first; n <= last; ++n) {
        signal?.throwIfAborted();
        const page = load(doc, n - 1);
        try {
          const body = page.getText().replace(/\r\n?|\n/g, eol);
          parts.push(body && !body.endsWith(eol) ? body + eol : body);
        } finally {
          page.close();
        }
      }
      return parts;
    },
    options.userPassword ?? options.ownerPassword,
  );
}

function finish<T>(promise: Promise<T>, cb?: Callback<T>) {
  if (!cb) return promise;
  promise.then(
    (value) => cb(null, value),
    (error) => cb(error),
  );
}

// pdf-text-extract supports optional options, binary and callback arguments.
type Result = string | string[];
export function extract(
  source: Input,
  opts?: Options | Callback<Result>,
  command?: string | Callback<Result>,
  cb?: Callback<Result>,
) {
  const options = typeof opts === 'function' ? {} : (opts ?? {});
  const done = typeof opts === 'function' ? opts : typeof command === 'function' ? command : cb;
  const promise =
    typeof command === 'string' && command !== 'pdftotext'
      ? Promise.reject(new Error('Custom PDF commands are unavailable on Workers'))
      : pages(source, options).then((parts) =>
          options.splitPages === false ? parts.join('\f') + '\f' : parts,
        );
  return finish(promise, done);
}

type Legacy = { from?: number; to?: number; f?: number; l?: number };
export const pdf = {
  info(source: Input, cb?: Callback<Record<string, string | number>>) {
    return finish(
      info(source).then((data) =>
        Object.fromEntries(
          Object.entries(data).map(([k, v]) => [
            k.toLowerCase().replaceAll(' ', '_'),
            k === 'Pages' ? Number(v) : v,
          ]),
        ),
      ),
      cb,
    );
  },
  pdfToText(source: Input, opts?: Legacy | Callback<string>, cb?: Callback<string>) {
    const config = typeof opts === 'function' ? {} : (opts ?? {});
    return finish(
      pages(source, { firstPage: config.f ?? config.from, lastPage: config.l ?? config.to }).then(
        (parts) => parts.join('\f') + '\f',
      ),
      typeof opts === 'function' ? opts : cb,
    );
  },
};

type PopplerOptions = {
  firstPageToConvert?: number;
  lastPageToConvert?: number;
  userPassword?: string;
  ownerPassword?: string;
  outputEncoding?: string;
  eolConvention?: Options['eol'];
  noPageBreaks?: boolean;
  maintainLayout?: boolean;
};

export class Poppler {
  async pdfToText(
    input: Input,
    outputFile?: string,
    options: PopplerOptions = {},
    extras: { signal?: AbortSignal } = {},
  ) {
    for (const option of Object.keys(options))
      if (
        ![
          'firstPageToConvert',
          'lastPageToConvert',
          'userPassword',
          'ownerPassword',
          'outputEncoding',
          'eolConvention',
          'noPageBreaks',
          'maintainLayout',
        ].includes(option)
      )
        throw new Error('Unsupported PDF text option: ' + option);
    const data = await pages(
      input,
      {
        firstPage: options.firstPageToConvert,
        lastPage: options.lastPageToConvert,
        encoding: options.outputEncoding,
        eol: options.eolConvention,
        userPassword: options.userPassword,
        ownerPassword: options.ownerPassword,
      },
      extras.signal,
    );
    const sep = options.noPageBreaks ? '' : '\f';
    const text = data.join(sep) + sep;
    if (outputFile && outputFile !== '-') {
      writeFileSync(outputFile, text);
      return '';
    }
    return options.maintainLayout ? text : text.trim();
  }
}
export default Poppler;
