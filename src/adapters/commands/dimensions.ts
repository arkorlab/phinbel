import { readFileSync } from 'node:fs';

import { ALL_FORMATS, BufferSource, Input } from 'mediabunny';

// Only the first video track's coded dimensions are needed. Do not ship an
// entire transcoder to Workers importing this metadata-only package.
export async function dimensions(file: string) {
  const input = new Input({ formats: ALL_FORMATS, source: new BufferSource(readFileSync(file)) });
  try {
    const [track] = await input.getVideoTracks();
    if (!track) throw new Error('No video dimensions found');
    return { width: await track.getCodedWidth(), height: await track.getCodedHeight() };
  } finally {
    input.dispose();
  }
}
