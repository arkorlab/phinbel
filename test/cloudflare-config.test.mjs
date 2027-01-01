import assert from 'node:assert/strict';
import test from 'node:test';

import readWorker from '../dist/cloudflare-config.cjs';

const worker = "{compatibilityDate:'2025-10-01', compatibilityFlags:['nodejs_compat']}";

test('Cloudflare config follows imported helpers and unambiguous const aliases', () => {
  const expected = { date: '2025-10-01', flags: ['nodejs_compat'] };
  for (const code of [
    `import {defineConfig as project} from '@cloudflare/config/public'
     import * as cf from '@cloudflare/config'
     export default project({worker: cf['defineWorker'](${worker})})`,
    `const date = '2025-10-01', flags = ['nodejs_compat'] as const
     const data = <Settings>{compatibilityDate: date, compatibilityFlags: [...flags]}
     const api = {name: date, ...data}
     const project = {worker: api} satisfies CloudflareConfig
     export {api, project as default}`,
    `import {defineWorker as app} from 'cf/config'
     export default () => {
       const value = app(${worker})
       return {worker: value}
     }`,
    `const api = ${worker}
     function check(value: typeof api, date: typeof api.compatibilityDate) {}
     export default {worker: api}`,
    `export default function config() {
       'use strict'
       const api = ${worker}
       return {worker: api}
     }`,
  ])
    assert.deepEqual(readWorker(code), expected, code);
});

test('Cloudflare config ignores shadowed and type-only imports and exports', () => {
  for (const code of [
    `import {defineWorker as app} from 'cf/config'
     export default (app) => ({worker: app(${worker})})`,
    `import * as cf from 'cf/config'
     export default (cf) => ({worker: cf.defineWorker(${worker})})`,
    `import * as cf from 'cf/config'
     export default cf[defineConfig]({worker: ${worker}})`,
    `import type {defineConfig} from 'cf/config'
     export default defineConfig({worker: ${worker}})`,
    `import {type defineWorker} from 'cf/config'
     export default {worker: defineWorker(${worker})}`,
    `const cfg = {worker: ${worker}}; export type {cfg as default}`,
    `const cfg = {worker: ${worker}}; export {type cfg as default}`,
    `const api = ${worker}; export default (api) => ({worker: api})`,
  ])
    assert.equal(readWorker(code), undefined, code);
});

test('Cloudflare config rejects mutation, forward references and ambiguous settings', () => {
  for (const code of [
    `const api = ${worker}; const alias = api; api.compatibilityFlags.pop(); export default {worker: alias}`,
    `const cfg = {worker: ${worker}}; consume(cfg); export {cfg as default}`,
    "const date = '2025-10-01'; date = env.DATE; export default {worker: {compatibilityDate: date}}",
    `export default {worker: api}; const api = ${worker}`,
    `const api = api; export default {worker: api}`,
    `const api = other, other = api; export default {worker: other}`,
    `export default {worker: ${worker}, get name() {throw new Error()}}`,
    `export default {worker: ${worker}, worker: ${worker}}`,
    `export default {worker: ${worker}}; export default {}`,
  ])
    assert.equal(readWorker(code), undefined, code);
});
