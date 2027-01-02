import { writeFileSync } from 'node:fs';

import pixels from '../image/pixels.cjs';
import { info, load, open, type Input } from './engine.js';

export function raster(source: Input, index: number, dpi = 72) {
  return open(source, async (doc) => {
    const page = load(doc, index);
    try {
      const { originalWidth, originalHeight } = page.getOriginalSize();
      const width = Math.round((originalWidth * dpi) / 72),
        height = Math.round((originalHeight * dpi) / 72);
      pixels.dimensions(width, height);
      const { data } = await page.render({
        render: 'bitmap',
        colorSpace: 'RGBA',
        width,
        height,
        scale: 1,
      });
      return { width, height, channels: 4, data, format: 'pdf' as const };
    } finally {
      page.close();
    }
  });
}

interface PDFImage {
  pdfFilePath: string;
  convertExtension: string;
  convertOptions: Record<string, string>;
  combinedImage: boolean;
  getOutputImagePathForPage(n: number): string;
}

export function getInfo(this: PDFImage) {
  return info(this.pdfFilePath);
}
export async function convertPage(this: PDFImage, index: number) {
  const options = this.convertOptions;
  for (const key of Object.keys(options))
    if (!['-quality', '-density', '-resize'].includes(key))
      throw new Error('Unsupported PDF image option: ' + key);
  const dpi = Number(options['-density'] ?? 72);
  let data: Parameters<typeof pixels.encode>[0] = await raster(this.pdfFilePath, index, dpi);
  if (options['-resize']) {
    const size = /^(\d+)x(\d+)(!?)$/.exec(options['-resize']);
    if (!size) throw new Error('Expected WIDTHxHEIGHT or WIDTHxHEIGHT!');
    data = pixels.resize(data, {
      width: +size[1],
      height: +size[2],
      fit: size[3] ? 'fill' : 'inside',
    });
  }
  const path = this.getOutputImagePathForPage(index);
  const format = this.convertExtension.toLowerCase().replace(/^jpg$/, 'jpeg');
  if (format !== 'png' && format !== 'jpeg') throw new Error('Expected png or jpeg');
  writeFileSync(path, pixels.encode(data, format, Number(options['-quality'] ?? 80)));
  return path;
}
export async function convertFile(this: PDFImage) {
  if (this.combinedImage) throw new Error('Combined PDF images require an external renderer');
  const count = Number((await getInfo.call(this)).Pages);
  const paths = [];
  for (let i = 0; i < count; i++) paths.push(await convertPage.call(this, i));
  return paths;
}
