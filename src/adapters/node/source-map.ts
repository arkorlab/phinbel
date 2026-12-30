import { decode } from '@jridgewell/sourcemap-codec';

import { invalid } from '../validation.js';

type Payload =
  | {
      version: number;
      sources: string[];
      names?: string[];
      mappings: string;
    }
  | {
      version: number;
      sections: { offset: { line: number; column: number }; map: Payload }[];
    };
interface Entry {
  generatedLine: number;
  generatedColumn: number;
  originalSource?: string;
  originalLine?: number;
  originalColumn?: number;
  name?: string;
}

// Keep unmapped segments. They end the range of the preceding mapping.
// Section offsets apply to every line but only the first line's columns.
function collect(map: Payload, entries: Entry[], line: number, column: number) {
  if ('sections' in map) {
    for (const section of map.sections) {
      const { line: row, column: col } = section.offset;
      collect(section.map, entries, line + row, row ? col : column + col);
    }
    return;
  }
  for (const [row, segments] of decode(map.mappings).entries()) {
    for (const [col, source, originalLine, originalColumn, name] of segments) {
      entries.push({
        generatedLine: line + row,
        generatedColumn: row ? col : column + col,
        originalSource: source === undefined ? undefined : map.sources[source],
        originalLine,
        originalColumn,
        name: name === undefined ? undefined : map.names?.[name],
      });
    }
  }
}

export class SourceMap {
  readonly #payload: Payload;
  readonly #entries: Entry[] = [];

  constructor(payload: Payload, _options?: { lineLengths?: number[] }) {
    if (!payload || typeof payload !== 'object' || Array.isArray(payload))
      throw invalid('payload must be an object');
    this.#payload = structuredClone(payload);
    collect(this.#payload, this.#entries, 0, 0);
  }
  get payload() {
    return structuredClone(this.#payload);
  }
  findEntry(line: number, column: number): Partial<Entry> {
    let low = 0;
    let high = this.#entries.length;
    while (low < high) {
      const mid = low + Math.floor((high - low) / 2);
      const entry = this.#entries[mid];
      if (
        entry.generatedLine > line ||
        (entry.generatedLine === line && entry.generatedColumn > column)
      )
        high = mid;
      else low = mid + 1;
    }
    return { ...this.#entries[low - 1] };
  }
  findOrigin(lineNumber: number, columnNumber: number) {
    const entry = this.findEntry(lineNumber - 1, columnNumber - 1);
    if (entry.originalSource === undefined) return {};
    return {
      name: entry.name,
      fileName: entry.originalSource,
      lineNumber: entry.originalLine! + lineNumber - entry.generatedLine!,
      columnNumber: entry.originalColumn! + columnNumber - entry.generatedColumn!,
    };
  }
}
