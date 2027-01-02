import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

import {
  Resvg as Renderer,
  type ResvgRenderOptions,
  type SystemFontsOptions,
} from '@resvg/resvg-wasm';

function normalize(options?: ResvgRenderOptions | null): ResvgRenderOptions | undefined {
  if (!options?.font || 'fontBuffers' in options.font) return options ?? undefined;
  const { fontFiles = [], fontDirs = [], ...font }: SystemFontsOptions = options.font;
  const filenames = fontFiles.concat(
    ...fontDirs.map((dir) =>
      readdirSync(dir, { withFileTypes: true })
        .filter((entry) => entry.isFile() && /\.(ttf|ttc|otf|otc)$/i.test(entry.name))
        .map((entry) => join(dir, entry.name)),
    ),
  );
  if (!filenames.length) return options;
  return {
    ...options,
    font: { ...font, fontBuffers: filenames.map((path) => new Uint8Array(readFileSync(path))) },
  };
}

type Drawing = InstanceType<typeof Renderer>;
export class RenderedImage {
  constructor(private image: ReturnType<Drawing['render']>) {}
  get width() {
    return this.image.width;
  }
  get height() {
    return this.image.height;
  }
  get pixels() {
    return Buffer.from(this.image.pixels);
  }
  asPng() {
    return Buffer.from(this.image.asPng());
  }
  free() {
    this.image.free();
  }
}
export class Resvg {
  private drawing: Drawing;
  constructor(svg: Uint8Array | string, options?: ResvgRenderOptions | null) {
    this.drawing = new Renderer(svg, normalize(options));
  }
  get width() {
    return this.drawing.width;
  }
  get height() {
    return this.drawing.height;
  }
  toString() {
    return this.drawing.toString();
  }
  getBBox() {
    return this.drawing.getBBox();
  }
  innerBBox() {
    return this.drawing.innerBBox();
  }
  cropByBBox(box: Parameters<Drawing['cropByBBox']>[0]) {
    this.drawing.cropByBBox(box);
  }
  imagesToResolve() {
    return this.drawing.imagesToResolve();
  }
  resolveImage(href: string, bytes: Uint8Array) {
    this.drawing.resolveImage(href, bytes);
  }
  render() {
    return new RenderedImage(this.drawing.render());
  }
  free() {
    this.drawing.free();
  }
}

export function render(svg: string | Uint8Array, options?: ResvgRenderOptions | null) {
  const drawing = new Resvg(svg, options);
  try {
    return drawing.render();
  } finally {
    drawing.free();
  }
}
export async function renderAsync(
  svg: string | Uint8Array,
  options?: ResvgRenderOptions | null,
  signal?: AbortSignal,
) {
  signal?.throwIfAborted();
  return render(svg, options);
}
