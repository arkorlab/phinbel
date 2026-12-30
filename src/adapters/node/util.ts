import host, { type ParseArgsConfig } from 'node:util';

import { invalid } from '../validation.js';
import { unimplemented } from './common.js';
import { parseArgs as parse } from './parseargs.js';
import { partial } from './partial.js';
import * as timing from './timing.js';

function handled(promise: Promise<unknown>) {
  if (!host.types.isPromise(promise)) throw invalid('promise must be a Promise');
  // Observe rejection without changing what later awaiters receive.
  Promise.prototype.then.call(promise, undefined, () => {});
}

// The parser backport predates allowNegative. Ask it for tokens so repeated
// positive and negative options retain their order, indices and raw names.
function parseFallback(config: ParseArgsConfig = {}) {
  if (!config || typeof config !== 'object' || Array.isArray(config))
    throw invalid('config must be an object');
  if (config.allowNegative !== undefined && typeof config.allowNegative !== 'boolean')
    throw invalid('allowNegative must be a boolean');
  if (!config.allowNegative) return parse(config);
  const options = { ...config.options };
  for (const [name, option] of Object.entries(options)) {
    if (option?.type === 'boolean') options['no-' + name] = { type: 'boolean' };
  }
  const parsed = parse({ ...config, options, tokens: true } as ParseArgsConfig);
  const seen = new Set<string>();
  for (const token of parsed.tokens!) {
    if (token.kind !== 'option') continue;
    const negative = token.rawName.startsWith('--no-') && token.value === undefined;
    if (negative) {
      delete parsed.values[token.name];
      token.name = token.name.slice(3);
    }
    const { name } = token;
    if (name === '__proto__') continue;
    const value = token.value ?? !negative;
    if (config.options?.[name]?.multiple) {
      if (!seen.has(name)) parsed.values[name] = [];
      (parsed.values[name] as (boolean | string)[]).push(value);
    } else parsed.values[name] = value;
    seen.add(name);
  }
  if (!config.tokens) delete parsed.tokens;
  return parsed;
}

function selectParser() {
  if (host.parseArgs) {
    try {
      host.parseArgs({ args: [] });
      return host.parseArgs;
    } catch (error) {
      if (
        !unimplemented(error) &&
        (error as Error)?.message !== 'node:util parseArgs is not implemented'
      )
        throw error;
    }
  }
  return parseFallback;
}

function supplement<T>(name: string, fallback: T): T {
  return (host as unknown as Record<string, T>)[name] ?? fallback;
}
export const parseArgs = /* @__PURE__ */ selectParser();
export const isPartialDeepStrictEqual = /* @__PURE__ */ supplement(
  'isPartialDeepStrictEqual',
  partial,
);
export const markPromiseAsHandled = /* @__PURE__ */ supplement('markPromiseAsHandled', handled);
export const debounce = /* @__PURE__ */ supplement('debounce', timing.debounce);
export const throttle = /* @__PURE__ */ supplement('throttle', timing.throttle);

function extend() {
  const api = Object.create(Object.getPrototypeOf(host), Object.getOwnPropertyDescriptors(host));
  return Object.assign(api, {
    parseArgs,
    isPartialDeepStrictEqual,
    markPromiseAsHandled,
    debounce,
    throttle,
  });
}
export default /* @__PURE__ */ extend();
