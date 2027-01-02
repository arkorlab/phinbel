import { readFile, writeFile } from 'node:fs/promises';

// Include the licenses of the dependencies actually shipped in each bundle.
export async function writeNotices(outdir, ...metafiles) {
  const packages = new Set();
  for (const { inputs } of metafiles) {
    for (const file of Object.keys(inputs)) {
      const dir = /^((?:.*\/)?node_modules\/(?:@[^/]+\/)?[^/]+)\//.exec(file)?.[1];
      if (dir) packages.add(dir);
    }
  }
  const notices = [];
  for (const dir of [...packages].sort()) {
    const { name, version } = JSON.parse(await readFile(dir + '/package.json', 'utf8'));
    const license = name === 'maybe-combine-errors' ? 'LICENSE.md' : 'LICENSE';
    notices.push(name + ' ' + version + '\n\n' + (await readFile(dir + '/' + license, 'utf8')));
    if (name === '@pkgjs/parseargs') {
      // The bundled primordials module carries a separate Node.js notice.
      const source = await readFile(dir + '/internal/primordials.js', 'utf8');
      notices.push(source.slice(0, source.indexOf('*/') + 2));
    }
  }
  await writeFile(outdir + 'THIRD-PARTY.txt', notices.join('\n'));
}
