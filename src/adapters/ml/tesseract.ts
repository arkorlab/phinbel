import { createWorker, type OEM, type WorkerParams } from 'tesseract.js';

// Preserve node-tesseract-ocr's recognize(input, config) API without
// interpolating the input or parameter values into a command string.
export async function recognize(
  input: Parameters<Awaited<ReturnType<typeof createWorker>>['recognize']>[0],
  config: Record<string, unknown> = {},
) {
  const {
    lang = 'eng',
    oem = 1,
    psm = 3,
    dpi,
    binary,
    debug,
    presets = [],
    'tessdata-dir': langPath,
    ...parameters
  } = config;
  if (binary && binary !== 'tesseract')
    throw new Error('External Tesseract binaries are unavailable');
  if ('user-words' in parameters || 'user-patterns' in parameters)
    throw new Error('External Tesseract dictionaries are unavailable');
  if (
    !Array.isArray(presets) ||
    presets.length > 1 ||
    !['txt', 'hocr', 'tsv'].includes(presets[0] ?? 'txt')
  )
    throw new Error('Expected one Tesseract output format: txt, hocr or tsv');
  const out = presets[0] === 'hocr' ? 'hocr' : presets[0] === 'tsv' ? 'tsv' : 'text';
  const worker = await createWorker(String(lang), Number(oem) as OEM, {
    langPath: langPath ? String(langPath) : undefined,
    logger: debug ? (e) => console.debug(e) : () => {},
  });
  try {
    const params = {
      ...parameters,
      tessedit_pageseg_mode: String(psm),
      ...(dpi ? { user_defined_dpi: String(dpi) } : {}),
    };
    await worker.setParameters(params as Partial<WorkerParams>);
    const { data } = await worker.recognize(input, {}, { [out]: true });
    if (typeof data[out] !== 'string') throw new Error('Tesseract did not produce ' + out);
    return data[out];
  } finally {
    await worker.terminate();
  }
}
