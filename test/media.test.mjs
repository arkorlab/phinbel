import test from 'node:test';

import { checkWorker } from './worker-build.mjs';

const picture = `
  const pixels=Buffer.from(encode({width:32,height:24,channels:3,data:new Uint8Array(32*24*3).fill(66)}));
  const path='/tmp/source.png';
  fs.writeFileSync(path,pixels);
`;

test('FFprobe reads a real Worker file and rejects malformed data without leaking global state', async (t) => {
  await checkWorker(
    t,
    `
    import probe from 'node-ffprobe';
    import ffprobe from 'ffprobe';
    import installer from '@ffprobe-installer/ffprobe';
    import {encode} from 'fast-png';
    import fs from 'node:fs';
  `,
    picture +
      `
    const before=globalThis.exitCode;
    assert.ok(installer.path.endsWith('.wasm'));
    assert.ok(fs.statSync(installer.path).size>0);
    assert.match(installer.version,/^\\d+\\.\\d+/);
    const info=await probe(path);
    assert.equal(info.streams[0].codec_name,'png');
    assert.equal(info.format.filename,path);
    const other=await ffprobe(path,{path:installer.path});
    assert.equal(other.streams[0].width,32);
    // FFprobe accepts a .png filename as a hint even for invalid bytes.
    const invalid='/tmp/broken.bin';
    fs.writeFileSync(invalid,'invalid');
    await assert.rejects(probe(invalid),/FFprobe|invalid|error/i);
    await assert.rejects(probe('/tmp/missing.mp4'),/ENOENT|no such file/i);
    assert.equal(globalThis.exitCode,before);
  `,
    /ffmpeg-core.*\.wasm$/,
  );
});

test('file and pipe conversions encode an MP4, read its dimensions, and decode a scaled frame', async (t) => {
  await checkWorker(
    t,
    `
    import {Converter} from 'ffmpeg-stream';
    import dimensions from 'get-video-dimensions';
    import installer from '@ffmpeg-installer/ffmpeg';
    import {encode,decode} from 'fast-png';
    import fs from 'node:fs';
    import {buffer} from 'node:stream/consumers';
  `,
    picture +
      `
    const movie='/tmp/movie.mp4';
    const conv=new Converter(installer.path);
    assert.ok(installer.version);
    conv.createInputStream({f:'image2pipe',vcodec:'png'}).end(pixels);
    conv.createOutputToFile(movie,{'c:v':'mpeg4','frames:v':1,threads:1,pix_fmt:'yuv420p'});
    await conv.run();
    assert.deepEqual(await dimensions(movie),{width:32,height:24});
    const next=new Converter();
    next.createInputFromFile(movie);
    const result=buffer(next.createOutputStream({f:'image2pipe',vcodec:'png',vf:'scale=16:12','frames:v':1,threads:1}));
    await next.run();
    const image=decode(await result);
    assert.deepEqual([image.width,image.height],[16,12]);
    assert.ok(Math.abs(image.data[0]-66)<5);
  `,
    /ffmpeg-core.*\.wasm$/,
  );
});

test('fluent-ffmpeg and ffmpeg use real codecs and format discovery', async (t) => {
  await checkWorker(
    t,
    `
    import ffmpeg from 'ffmpeg';
    import fluent from 'fluent-ffmpeg';
    import {promisify} from 'node:util';
    import {encode} from 'fast-png';
    import fs from 'node:fs';
  `,
    picture +
      `
    const formats=await promisify(fluent.getAvailableFormats)();
    assert.ok(formats.mp4.canMux);
    const info=await ffmpeg(path);
    assert.equal(info.metadata.raw.streams[0].height,24);
  `,
    /ffmpeg-core.*\.wasm$/,
  );
});
