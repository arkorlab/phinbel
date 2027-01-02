import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

// Adapt only the pinned private copy of buffer. This keeps the same behavior
// for slices, stream chunks and buffers returned by other package adapters
// without changing the application's Buffer constructor or prototypes.
const entry = fileURLToPath(import.meta.resolve('phinbel-buffer'));

export const workerBuffer = {
  name: 'worker-buffer',
  setup(build) {
    let loaded = false;
    build.onEnd(({ errors }) => {
      if (!loaded && !errors.length)
        throw new Error('Expected the pinned buffer shim in the Worker bundle');
    });
    build.onLoad({ filter: /[\\/]index\.js$/ }, async ({ path }) => {
      if (path !== entry) return;
      let contents = (await readFile(path, 'utf8')).replaceAll('\r\n', '\n');
      function edit(pattern, replacement, count = 1) {
        if (Array.from(contents.matchAll(pattern)).length !== count)
          throw new Error('Recheck buffer shim layout: ' + pattern);
        contents = contents.replace(pattern, () => replacement);
      }
      // Node 26.15 ignores non-ASCII Base64 characters (already handled by
      // buffer's base64clean) and stops at non-ASCII hex digits. Never
      // truncate code units to bytes before recognizing digits or padding.
      // parseInt accepts partial pairs, signs and whitespace. Write only
      // complete pairs and respect a caller-supplied zero-length limit.
      edit(
        /function hexWrite \([\s\S]*?(?=function utf8Write )/g,
        `function hexDigit(code) {
          if (code >= 48 && code <= 57) return code - 48
          const lower = code | 32
          return lower >= 97 && lower <= 102 ? lower - 87 : -1
        }
        function hexWrite(buf, string, offset, length) {
          const size = Math.min(length, Math.floor(string.length / 2))
          for (let i = 0; i < size; i++) {
            const high = hexDigit(string.charCodeAt(i * 2))
            const low = hexDigit(string.charCodeAt(i * 2 + 1))
            if (high < 0 || low < 0) return i
            buf[offset + i] = (high << 4) | low
          }
          return size
        }
        `,
      );
      // The decoder accepts both alphabets and missing padding.
      edit(
        /case 'base64':\n        return base64Slice\(this, start, end\)/g,
        `case 'base64url':
        return base64Slice(this, start, end).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '')
      case 'base64':
        return base64Slice(this, start, end)`,
      );
      edit(
        /case 'base64':(?!\n        return base64Slice)/g,
        "case 'base64url': case 'base64':",
        3,
      );
      // byteLength estimates the decoded size from the input length and
      // at most two trailing padding characters. It does not parse the data.
      edit(
        /return base64ToBytes\(string\).length/g,
        `return Math.floor((len - (string.endsWith('==') ? 2 : string.endsWith('=') ? 1 : 0)) * 3 / 4)`,
      );
      // WHATWG codecs consume incomplete UTF-8 prefixes and unpaired
      // surrogates like Node. Buffer preserves the initial BOM. encodeInto
      // never writes a partial character when the destination is short.
      edit(
        /function utf8Slice \(buf, start, end\) \{[\s\S]*?(?=function asciiSlice )/g,
        `function utf8Slice(buf,start,end) {
          return new TextDecoder('utf-8',{ignoreBOM:true}).decode(buf.subarray(start,end))
        }
        `,
      );
      edit(
        /function utf8ToBytes \(string, units\) \{[\s\S]*?(?=function asciiToBytes )/g,
        'function utf8ToBytes(string) { return new TextEncoder().encode(string) }\n',
      );
      edit(
        /return blitBuffer\(utf8ToBytes\(string, buf.length - offset\), buf, offset, length\)/g,
        'return new TextEncoder().encodeInto(string, buf.subarray(offset, offset + length)).written',
      );
      loaded = true;
      return { contents, loader: 'js' };
    });
  },
};
