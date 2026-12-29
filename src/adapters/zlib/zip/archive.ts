import { Readable } from 'node:stream';

import { fromMember, header, serializeEntry, ZipEntry } from './entry.js';
import { decode, directoryOf } from './read.js';
import {
  type ArchiveOptions,
  badArgument,
  Bytes,
  type EntryOptions,
  error,
  type Input,
  memory,
  settings,
  type Source,
  text,
} from './shared.js';
import { directory, type IndexEntry } from './write.js';

type Entries = Iterable<ZipEntry> | AsyncIterable<ZipEntry>;

export function checked(entry: ZipEntry) {
  if (!(entry instanceof ZipEntry)) badArgument('entry');
  return entry;
}

export function createZipArchiveSync(
  entries: Iterable<ZipEntry>,
  options?: string | ArchiveOptions,
) {
  return serializeSync(entries, settings(options));
}

export function* serializeSync(
  entries: Iterable<ZipEntry>,
  { comment, baseOffset }: ReturnType<typeof settings>,
) {
  const index: IndexEntry[] = [];
  let offset = baseOffset;
  const iterator = entries[Symbol.iterator]();
  let next = iterator.next();
  try {
    while (!next.done) {
      const entry = checked(next.value);
      index.push({ header: entry[header], offset });
      for (const chunk of entry) {
        offset += chunk.length;
        yield chunk;
      }
      next = iterator.next();
    }
    yield* directory(index, offset, comment);
  } finally {
    // A synchronous container can own pending streams after a failed entry.
    if (!next.done) {
      next.value?.[Symbol.dispose]?.();
      if (Array.isArray(entries) || entries instanceof Set) {
        for (let item = iterator.next(); !item.done; item = iterator.next())
          item.value?.[Symbol.dispose]?.();
      } else iterator.return?.();
    }
  }
}

export function createZipArchive(entries: Entries, options?: string | ArchiveOptions) {
  return serializeArchive(entries, settings(options));
}

export function serializeArchive(
  entries: Entries,
  { comment, baseOffset }: ReturnType<typeof settings>,
) {
  const index: IndexEntry[] = [];
  const controller = new AbortController();
  async function* serialize() {
    let offset = baseOffset;
    for await (const entry of entries) {
      checked(entry);
      index.push({ header: entry[header], offset });
      try {
        controller.signal.throwIfAborted();
        for await (const chunk of entry[serializeEntry](controller.signal)) {
          offset += chunk.length;
          yield chunk;
        }
      } finally {
        entry[Symbol.dispose]();
      }
    }
    yield* directory(index, offset, comment);
  }
  // Async generators queue return() behind an outstanding next(). Interrupt
  // the source first so a stalled file or socket cannot hold up destruction.
  // Never advance a lazy iterable during cleanup (zipFiles opens on demand).
  const iterator = serialize();
  return Readable.from(
    {
      [Symbol.asyncIterator]() {
        return {
          next: () => iterator.next(),
          return() {
            controller.abort();
            if (Array.isArray(entries) || entries instanceof Set) {
              for (const entry of entries) entry?.[Symbol.dispose]?.();
            }
            return iterator.return(undefined);
          },
        };
      },
    },
    { objectMode: false },
  );
}

export class ZipIndex {
  protected readonly entriesByName = new Map<string, ZipEntry>();
  protected readonly originalComment: Buffer;
  protected directoryStart: number;

  constructor(source: Source) {
    const { offset, comment, members } = directoryOf(source);
    this.directoryStart = offset;
    this.originalComment = comment;
    for (const member of members) {
      this.entriesByName.set(member.header.name, ZipEntry[fromMember](member));
    }
  }

  get size() {
    return this.entriesByName.size;
  }
  get comment() {
    return decode(this.originalComment);
  }
  keys() {
    return this.entriesByName.keys();
  }
  has(name: string) {
    return this.entriesByName.has(text(name, 'name'));
  }

  protected lookup(name: string) {
    const entry = this.entriesByName.get(text(name, 'name'));
    if (!entry) throw error('ERR_ZIP_ENTRY_NOT_FOUND', 'No ZIP entry named ' + name);
    return entry;
  }
}

export class ZipBuffer extends ZipIndex {
  constructor(data: Input) {
    super(memory(data));
  }
  get [Symbol.toStringTag]() {
    return 'ZipBuffer';
  }
  get writable() {
    return true;
  }
  get(name: string) {
    return this.lookup(name);
  }
  entries() {
    return this.entriesByName.entries();
  }
  values() {
    return this.entriesByName.values();
  }
  [Symbol.iterator]() {
    return this.entries();
  }

  forEach(
    callback: (entry: ZipEntry, name: string, archive: ZipBuffer) => void,
    thisArg?: unknown,
  ) {
    for (const [name, entry] of this.entries()) callback.call(thisArg, entry, name, this);
  }

  delete(name: string) {
    return this.entriesByName.delete(text(name, 'name'));
  }
  clear() {
    this.entriesByName.clear();
  }

  addEntry(entry: ZipEntry) {
    this.entriesByName.set(checked(entry).name, entry);
    return entry;
  }

  addSync(filename: string, data: Input, options?: EntryOptions) {
    return this.addEntry(ZipEntry.createSync(filename, data, options));
  }

  async add(filename: string, data: Input, options?: EntryOptions) {
    return this.addEntry(await ZipEntry.create(filename, data, options));
  }

  toBufferSync(options?: string | ArchiveOptions) {
    const params = settings(options, this.originalComment);
    return Bytes.concat([...serializeSync(this.values(), params)]);
  }

  async toBuffer(options?: string | ArchiveOptions) {
    const params = settings(options, this.originalComment);
    const chunks: Buffer[] = [];
    for await (const chunk of serializeArchive([...this.values()], params)) chunks.push(chunk);
    return Bytes.concat(chunks);
  }
}
