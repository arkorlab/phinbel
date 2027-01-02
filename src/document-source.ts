import { packageAssets, workerBaseURL } from './package-assets.js';

const fonts = [
  'Courier',
  'Courier-Bold',
  'Courier-BoldOblique',
  'Courier-Oblique',
  'Helvetica',
  'Helvetica-Bold',
  'Helvetica-BoldOblique',
  'Helvetica-Oblique',
  'Times-Roman',
  'Times-Bold',
  'Times-BoldItalic',
  'Times-Italic',
  'Symbol',
  'ZapfDingbats',
];

// Use PDFKit's own font data. The browser build ships the individual metrics
// as modules but never registers the fonts selected by the document defaults.
export function standardFonts(
  name: string,
  code: string,
  assets: ReturnType<typeof packageAssets>,
) {
  if (name === 'pdfkit' && code.includes("__dirname + '/data/Helvetica.afm'")) {
    for (const font of fonts)
      code = code.replace("fs.readFileSync(__dirname + '/data/" + font + ".afm', 'utf8')", () =>
        assets.text('js/data/' + font + '.afm'),
      );
    return code.replace(
      'fs.readFileSync(`${__dirname}/data/sRGB_IEC61966_2_1.icc`)',
      () => 'Buffer.from(' + assets.bytes('js/data/sRGB_IEC61966_2_1.icc') + ')',
    );
  }

  const anchor = 'const getStandardFont = name => {';
  if (
    !code.includes(anchor) ||
    !code.includes('const registerStdFonts = (...fontData) => {') ||
    code.includes('/* phinbel: fonts */')
  )
    return code;
  // The browser build registers its embedded ICC bytes in a private map.
  // Use the same key for registration and PDF/A output on older Workers.
  if (
    name === 'pdfkit' &&
    code.includes('registerFile(getIccProfilePath(), fromBase64(iccProfileBase64));')
  )
    code = code.replace(
      'let iccProfilePath;',
      `let iccProfilePath = new URL('./data/sRGB_IEC61966_2_1.icc', ${workerBaseURL}).href;`,
    );
  const ids = fonts.map((name) => name.replace('-', ''));
  const head =
    name === 'pdfkit'
      ? ids
          .map((id) => 'import phinbel' + id + ' from "./standard-fonts/' + id + '.mjs";\n')
          .join('')
      : '';
  const args = ids.map((id) =>
    name === 'pdfkit' ? 'phinbel' + id : 'require("pdfkit/standard-fonts/' + id + '")',
  );
  return (
    head +
    code.replace(
      anchor,
      () => '/* phinbel: fonts */\nregisterStdFonts(' + args.join(',') + ');\n' + anchor,
    )
  );
}

export function svgFonts(entry: string, code: string, assets: ReturnType<typeof packageAssets>) {
  const open = 'fontkit.openSync(filename)';
  if (!code.includes(open)) return code;
  const read = 'phinbelReadFont(filename)';
  const file =
    entry === 'src/config.js'
      ? read
      : '!config.fontDir && fontMap[fontFamily]==="OpenSans-Regular.ttf" ? Buffer.from(' +
        assets.bytes('fonts/OpenSans-Regular.ttf') +
        ') : ' +
        read;
  return (
    'import {readFileSync as phinbelReadFont} from "node:fs";\n' +
    code.replace(open, () => 'fontkit.create(' + file + ')')
  );
}

// excel-export keeps a shared strings table in module scope. A separate
// closure per invocation also permits reentrancy from beforeCellWrite.
export function workbook(entry: string, code: string) {
  if (entry === 'sheet.js') return code.replace('delete e;', '');
  const init = "require('node-zip');";
  const anchor = 'var sharedStringsFront =';
  if (!code.startsWith(init) || !code.includes(anchor) || !code.includes('delete xlsx;'))
    return code;
  return (
    code
      .replace(init, "var JSZip = require('node-zip');")
      .replace(/Date\.prototype\.(?:getJulian|oaDate) = function\(\) \{[^}]*\};/g, '')
      .replace(/\bdelete (?:e|shareStrings|xlsx);/g, '')
      .replace(anchor, 'function workbook(){var exports={};\n' + anchor) +
    '\nreturn exports;}\n' +
    'exports.execute = config => workbook().execute(config);\n' +
    'exports.executeAsync = (config, cb) => workbook().executeAsync(config, cb);\n'
  );
}
