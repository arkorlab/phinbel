import { readFileSync } from 'node:fs';

import { PDFiumLibrary, type PDFiumDocument, type PDFiumPage } from '@hyzyla/pdfium';

export type Input = string | Uint8Array;

// Keep native handles, buffers and page caches in this operation. Closing
// the library before the asynchronous render has completed invalidates them.
export async function open<T>(
  source: Input,
  fn: (doc: PDFiumDocument) => T | Promise<T>,
  password?: string,
) {
  const data = typeof source === 'string' ? readFileSync(source) : source;
  if (!(data instanceof Uint8Array)) throw new TypeError('Expected PDF bytes or a file path');
  const library = await PDFiumLibrary.init();
  try {
    const doc = await library.loadDocument(data, password);
    try {
      return await fn(doc);
    } finally {
      doc.destroy();
    }
  } finally {
    library.destroy();
  }
}
export function load(doc: PDFiumDocument, index: number): PDFiumPage {
  if (!Number.isSafeInteger(index) || index < 0 || index >= doc.getPageCount())
    throw new RangeError('Invalid PDF page index: ' + index);
  return doc.getPage(index);
}

export function info(source: Input) {
  return open(source, (doc) => {
    const fields: Record<string, string> = { Pages: String(doc.getPageCount()) };
    for (const name of [
      'Title',
      'Author',
      'Subject',
      'Keywords',
      'Creator',
      'Producer',
      'CreationDate',
      'ModDate',
    ]) {
      const value = doc.getMetaText(name);
      if (value) fields[name] = value;
    }
    if (doc.getPageCount()) {
      const page = load(doc, 0);
      try {
        const size = page.getOriginalSize();
        fields['Page size'] = size.originalWidth + ' x ' + size.originalHeight + ' pts';
      } finally {
        page.close();
      }
    }
    return fields;
  });
}
