export type Batch = Uint8Array[];
export type Cursor = { position: number };

export function sizeOf(chunks: Batch) {
  return chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0);
}

// Store a batch once, even if multiple readers still need it. Account for
// bytes at insertion time since a caller may transfer the underlying buffer.
export class ByteQueue {
  #batches = new Map<number, { chunks: Batch; size: number }>();
  #start = 0;
  #end = 0;
  #size = 0;
  readonly readers = new Set<Cursor>();

  get size() {
    return this.#size;
  }
  attach() {
    const cursor = { position: this.#start };
    this.readers.add(cursor);
    return cursor;
  }
  detach(cursor: Cursor) {
    if (this.readers.delete(cursor) && this.readers.size) this.#trim();
  }
  append(chunks: Batch, size = sizeOf(chunks)) {
    this.#batches.set(this.#end++, { chunks, size });
    this.#size += size;
  }
  take(cursor?: Cursor) {
    if (this.#start === this.#end) return;
    if (!cursor) {
      // push() delivers all queued writes as a single batch.
      const chunks: Batch = [];
      for (const batch of this.#batches.values()) {
        for (const chunk of batch.chunks) chunks.push(chunk);
      }
      this.clear();
      return chunks;
    }
    const position = Math.max(this.#start, cursor.position);
    if (position === this.#end) return;
    const { chunks } = this.#batches.get(position)!;
    cursor.position = position + 1;
    if (position === this.#start) this.#trim();
    return chunks;
  }
  #trim() {
    let first = this.#end;
    for (const reader of this.readers) first = Math.min(first, reader.position);
    while (this.#start < first) this.drop();
  }
  drop() {
    this.#size -= this.#batches.get(this.#start)!.size;
    this.#batches.delete(this.#start++);
  }
  clear() {
    this.#batches.clear();
    this.#start = this.#end;
    this.#size = 0;
  }
}
