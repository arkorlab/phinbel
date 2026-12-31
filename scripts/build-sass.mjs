import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';

import { build } from 'esbuild';

import { dartSass } from '../dist/dart-source.js';

// sass-embedded normally starts a Dart executable. Use the official JS
// compiler of the matching release, preserving the public JS entry API.
export async function buildSass(outdir) {
  const resolve = createRequire(
    new URL('../test/fixtures/rendering/package.json', import.meta.url),
  ).resolve;
  const root = dirname(resolve('sass'));
  const pkg = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
  if (pkg.name !== 'sass' || pkg.version !== '2.3.0')
    throw new Error('Review the Dart Sass compiler');
  const result = await build({
    entryPoints: [join(root, 'sass.node.js')],
    outfile: join(outdir, 'sass.cjs'),
    format: 'cjs',
    platform: 'node',
    bundle: true,
    metafile: true,
    minifyWhitespace: true,
    target: 'es2023',
    plugins: [
      {
        name: 'dart-sass',
        setup(ctx) {
          ctx.onLoad({ filter: /\/sass\.dart\.js$/ }, async ({ path }) => {
            const original = await readFile(path, 'utf8');
            const contents = dartSass(original);
            if (contents === original) throw new Error('Review the Dart Sass compiler');
            return { contents };
          });
        },
      },
    ],
  });
  return result.metafile;
}
