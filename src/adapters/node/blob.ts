// Keep the host's byte storage, MIME handling and stream cancellation. Only
// objects returned by an adapted constructor, slice or fs call are extended.
function textStream(this: Blob) {
  return this.stream().pipeThrough(new TextDecoderStream());
}

function slice(this: Blob, start?: number, end?: number, type?: string) {
  return withTextStream(globalThis.Blob.prototype.slice.call(this, start, end, type));
}

export function hasTextStream(blob: Blob) {
  return 'textStream' in blob && typeof blob.textStream === 'function';
}

function extend<T extends typeof globalThis.Blob | typeof globalThis.File>(Base: T): T {
  if (!Base || hasTextStream(Base.prototype)) return Base;
  const Extended = class extends (Base as typeof globalThis.Blob) {
    static [Symbol.hasInstance](value: unknown): boolean {
      if (this === Extended) return value instanceof Base;
      return super[Symbol.hasInstance](value);
    }
  };
  Object.defineProperties(Extended.prototype, {
    textStream: { value: textStream, configurable: true, writable: true },
    slice: { value: slice, configurable: true, writable: true },
  });
  return Object.defineProperty(Extended, 'name', { value: Base.name }) as T;
}

export const Blob = /* @__PURE__ */ extend(globalThis.Blob);
export const File = /* @__PURE__ */ extend(globalThis.File);

export function withTextStream(blob: Blob): Blob {
  if (!hasTextStream(blob)) Object.setPrototypeOf(blob, Blob.prototype);
  return blob;
}
