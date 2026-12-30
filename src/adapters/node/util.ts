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
  // Workers do not always expose the argv arrays the backport inspects.
  if (config.args == null && (!globalThis.process?.execArgv || !globalThis.process?.argv))
    config = { ...config, args: globalThis.process?.argv?.slice(2) ?? [] };
  if (!config.allowNegative) return parse(config);
  if (config.tokens != null && typeof config.tokens !== 'boolean')
    throw invalid('tokens must be a boolean');
  const declared = config.options ?? {};
  if (typeof declared !== 'object' || Array.isArray(declared))
    throw invalid('options must be an object');
  const options = { ...declared };
  for (const [name, option] of Object.entries(declared)) {
    // A declared string option such as --no-color still takes its value.
    if (option?.type === 'boolean' && !Object.hasOwn(options, 'no-' + name))
      options['no-' + name] = { type: 'boolean' };
  }
  const parsed = parse({ ...config, options, tokens: true } as ParseArgsConfig);
  // Replay the normalized names, then apply defaults. The backport already
  // filled in defaults under the unnormalized (potentially negated) names.
  const values: typeof parsed.values = Object.create(null);
  for (const token of parsed.tokens!) {
    if (token.kind !== 'option' || token.name === '__proto__') continue;
    const negative = token.name.startsWith('no-') && token.value === undefined;
    if (negative) token.name = token.name.slice(3);
    const { name } = token;
    const value = token.value ?? !negative;
    if (declared[name]?.multiple) {
      const entries = (values[name] ??= []);
      (entries as (boolean | string)[]).push(value);
    } else values[name] = value;
  }
  for (const [name, option] of Object.entries(declared)) {
    if (name !== '__proto__' && option.default !== undefined && !Object.hasOwn(values, name))
      values[name] = option.default;
  }
  parsed.values = values;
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
