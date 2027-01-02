import { writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { basename } from 'node:path';

import { crcStream, rules, sourceRules } from '../dist/rules.js';

// esbuild's split CommonJS chunks expose only default. Discover the named
// API of our own compiled adapters at pack time, never by running packages
// from the application being bundled. Keep the original CJS object as default.
const require = createRequire(import.meta.url);
const adapters = new Set([crcStream.portable]);
for (const { missingReplacement } of sourceRules) {
  if (missingReplacement?.endsWith('.cjs')) adapters.add(missingReplacement);
}
for (const rule of rules) {
  if (rule.strategy !== 'adapter') continue;
  for (const path of [rule.replacement, rule.variant?.replacement]) {
    if (path?.endsWith('.cjs')) adapters.add(path);
  }
}
for (const path of adapters) {
  const file = require.resolve('../dist/' + path);
  const names = Object.keys(require(file))
    .filter((key) => key !== 'default')
    .sort();
  // Node's static CommonJS analysis cannot discover properties assigned
  // by factories or Object.assign. Read them from the actual default.
  const lines = ["import api from './" + basename(file) + "';", 'export default api;'];
  if (names.length) lines.push('export const { ' + names.join(', ') + ' } = api;');
  await writeFile(file + '.mjs', lines.join('\n') + '\n');
}
