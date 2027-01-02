import { readFile, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { runInNewContext } from 'node:vm';

// The pinned single-threaded loader expects self.location even when given
// the complete Wasm binary. Supply it only to the loader, at package build time.
const loader = createRequire(import.meta.url).resolve('@ffmpeg/core');
const wasmBinary = await readFile(new URL(import.meta.resolve('@ffmpeg/core/wasm')));
const module = { exports: {} };
runInNewContext(await readFile(loader, 'utf8'), {
  module,
  exports: module.exports,
  self: { location: { href: import.meta.url } },
  TextDecoder,
  performance,
  console,
});

// Only queries that describe the linked module itself have a fixed answer.
// Run each in a fresh instance just like a Worker invocation.
const listings = {};
const versions = {};
for (const [tool, ...args] of [
  ['ffmpeg', '-hide_banner', '-formats'],
  ['ffmpeg', '-hide_banner', '-encoders'],
  ['ffmpeg', '-formats'],
  ['ffmpeg', '-encoders'],
  ['ffmpeg', '-codecs'],
  ['ffmpeg', '-filters'],
  ['ffmpeg', '-version'],
  ['ffprobe', '-version'],
]) {
  const core = await module.exports({ wasmBinary });
  const output = { stdout: '', stderr: '' };
  core.setLogger(({ type, message }) => {
    output[type] += message + '\n';
  });
  const status = tool === 'ffmpeg' ? core.exec(...args) : core.ffprobe(...args);
  if (status !== 0 || !output.stdout)
    throw new Error('Cannot query ' + tool + ' ' + args.join(' '));
  if (args[0] === '-version') {
    const version = /\bversion\s+(\S+)/.exec(output.stdout)?.[1];
    if (!version) throw new Error('Cannot determine the linked ' + tool + ' version');
    versions[tool] = version;
  } else listings[JSON.stringify(args)] = output;
}
for (const [name, data] of [
  ['lists', listings],
  ['versions', versions],
]) {
  await writeFile(
    new URL('../dist/adapters/portable/ffmpeg-' + name + '.cjs', import.meta.url),
    'module.exports = ' + JSON.stringify(data) + ';\n',
  );
}
