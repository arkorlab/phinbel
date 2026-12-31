import { readFile } from 'node:fs/promises';
import { basename, dirname } from 'node:path';

import { parse } from 'exifr';
import { imageSize } from 'image-size';

const mime: Record<string, string> = {
  jpg: 'image/jpeg',
  png: 'image/png',
  webp: 'image/webp',
  gif: 'image/gif',
  tiff: 'image/tiff',
  heic: 'image/heic',
  avif: 'image/avif',
};

// No background ExifTool process. Only inspect the bytes supplied to this
// operation. In particular never let a tag turn into a URL or file name.
export class ExifTool {
  #ended = false;
  get ended() {
    return this.#ended;
  }
  async end() {
    this.#ended = true;
  }
  async read(path: string, options?: Record<string, unknown>) {
    if (this.#ended) throw new Error('ExifTool has ended');
    if (options && Object.keys(options).length)
      throw new Error('External ExifTool options are unavailable on Workers');
    const bytes = await readFile(path);
    const { type, width, height } = imageSize(bytes);
    if (!type || !mime[type]) throw new Error('Unsupported image type: ' + type);
    const metadata = await parse(bytes, { translateValues: false });
    return {
      ...metadata,
      SourceFile: path,
      Directory: dirname(path),
      FileName: basename(path),
      FileType: type === 'jpg' ? 'JPEG' : type.toUpperCase(),
      FileTypeExtension: type,
      MIMEType: mime[type],
      ImageWidth: width,
      ImageHeight: height,
      ImageSize: width + 'x' + height,
      Megapixels: (width * height) / 1e6,
    };
  }
}
export const exiftool = new ExifTool();
